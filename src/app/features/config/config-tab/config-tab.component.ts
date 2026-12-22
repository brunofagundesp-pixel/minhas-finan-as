import { Component, Input, OnDestroy, OnInit } from '@angular/core';
import { firstValueFrom, Subscription, forkJoin, of } from 'rxjs';
import { take } from 'rxjs/operators';
import { PluggyConnect } from 'pluggy-connect-sdk';

import {
  TAG_PALETTE,
  TagCatalogItem,
  normalizeTagName,
  normalizeTagLabel
} from '../../../core/models/tag.model';
import { AuthService } from '../../../core/services/auth.service';
import { ExportService } from '../../../core/services/export.service';
import { FinanceApiService, MonthDefinition, CardLaunch, CreditCard } from '../../../core/services/finance-api.service';
import { TagsService } from '../../../core/services/tags.service';
import { environment } from '../../../../environments/environment';

interface PluggyCandidate {
  id: string;
  date: string;
  amount: number;
  description: string;
  account: string;
  accountId: string;
  accountType: 'BANK' | 'CREDIT';
  accountSubtype: string;
  accountNumber: string;
  direction: 'CREDIT' | 'DEBIT';
  status: string;
  currencyCode: string;
  originalDescription: string;
  installmentNumber: number | null;
  totalInstallments: number | null;
  purchaseDate: string | null;
  selected?: boolean;
  alreadyImported?: boolean;
}

interface PluggyCandidateDay {
  key: string;
  day: string;
  weekday: string;
  candidates: PluggyCandidate[];
}

interface PluggyAccount {
  id: string;
  name: string;
  type: 'BANK' | 'CREDIT';
  subtype: string;
  number: string;
  currencyCode: string;
  itemName?: string;
}

interface PluggyConnection {
  itemId: string;
  name: string;
  status: string;
  createdAt?: string;
}

type PluggyPeriod = 'yesterday' | 'last7Days' | 'last30Days' | 'currentMonth' | 'previousMonth' | 'custom';
type PluggyMovementFilter = 'all' | 'expenses' | 'income';

interface TagEditState {
  originalName: string;
  name: string;
  color: string;
}

interface PendingTagDeletion {
  tag: TagCatalogItem;
  affectedEventsCount: number;
  affectedLaunchesCount: number;
  passwordInput: string;
  passwordError: string;
  /** Quando true, ignora o passo de senha (login via Google etc.). */
  passwordSkipped: boolean;
  isProcessing: boolean;
}

interface PendingPluggyImport {
  selected: PluggyCandidate[];
  dailyCount: number;
}

/**
 * Tela de configurações gerais. Por enquanto contém apenas o gerenciamento
 * do catálogo de tags (renomear, trocar cor, excluir). É o ponto de entrada
 * planejado para futuras seções de preferências.
 */
@Component({
  selector: 'app-config-tab',
  templateUrl: './config-tab.component.html',
  styleUrls: ['./config-tab.component.scss']
})
export class ConfigTabComponent implements OnInit, OnDestroy {
  @Input() integrationsOnly = false;
  tags: TagCatalogItem[] = [];
  isLoading = true;
  errorMessage = '';
  pluggyCandidates: PluggyCandidate[] = [];
  pluggyAccounts: PluggyAccount[] = [];
  pluggyConnections: PluggyConnection[] = [];
  showPluggyConnectionDetails = false;
  mobileFiltersOpen = false;
  isPluggyOwner = false;
  isConnectingPluggy = false;
  pluggyCardMappings: Record<string, string> = {};
  pluggyMappingError = '';
  pluggyMappingFeedback = '';
  isLoadingPluggyAccounts = false;
  pluggyPeriod: PluggyPeriod = 'last30Days';
  pluggyMovementFilter: PluggyMovementFilter = 'all';
  pluggySearchTerm = '';
  pluggySelectedAccountId = '';
  showImportedPluggyCandidates = false;
  pluggyCustomDateFrom = '';
  pluggyCustomDateTo = '';
  showPluggyDateRangePicker = false;
  pluggyMessage = '';
  pluggyError = '';
  pluggyConnectErrorDetails = '';
  isLoadingPluggy = false;
  isImportingPluggy = false;

  /** Tag em edição (null = ninguém). */
  editing: TagEditState | null = null;

  /** Estado da modal de exclusão (null = fechada). */
  pendingDelete: PendingTagDeletion | null = null;

  /** Estado da modal de importação como diárias (null = fechada). */
  pendingPluggyImport: PendingPluggyImport | null = null;

  /** Paleta exposta para o template. */
  readonly palette: ReadonlyArray<string> = TAG_PALETTE;

  private subscription = new Subscription();
  private hasAutoLoadedPluggyMovements = false;
  private cachedPluggyCandidatesSource: PluggyCandidate[] | null = null;
  private cachedPluggySearchTerm = '';
  private cachedPluggyAccountId = '';
  private cachedPluggyMovementFilter: PluggyMovementFilter = 'all';
  private cachedPluggyImportedToggle = false;
  private cachedPluggyVisibleCandidates: PluggyCandidate[] = [];
  private cachedPluggyDaysSource: PluggyCandidate[] | null = null;
  private cachedPluggyDaysLimit = 0;
  private cachedPluggyVisibleDays: PluggyCandidateDay[] = [];
  private cachedPluggyTotalsSource: PluggyCandidate[] | null = null;
  private cachedPluggyTotals = { income: 0, expense: 0 };
  private pluggyVisibleMovementLimit = 100;
  private months: MonthDefinition[] = [];
  private cardLaunches: CardLaunch[] = [];
  private cards: CreditCard[] = [];

  /** Ano e mês selecionados para exportação (default = mês atual). */
  exportYear: number = new Date().getFullYear();
  exportMonth: number = new Date().getMonth() + 1;

  readonly exportMonthOptions: ReadonlyArray<{ value: number; label: string }> = [
    { value: 1, label: 'janeiro' }, { value: 2, label: 'fevereiro' },
    { value: 3, label: 'março' }, { value: 4, label: 'abril' },
    { value: 5, label: 'maio' }, { value: 6, label: 'junho' },
    { value: 7, label: 'julho' }, { value: 8, label: 'agosto' },
    { value: 9, label: 'setembro' }, { value: 10, label: 'outubro' },
    { value: 11, label: 'novembro' }, { value: 12, label: 'dezembro' }
  ];
  exportYearOptions: number[] = [];
  private readonly pluggyApiUrl = environment.pluggyApiUrl;

  get hasImportablePluggyCandidates(): boolean {
    return this.pluggyVisibleCandidates.some((candidate) => this.isPluggyCandidateImportable(candidate) && candidate.selected && !candidate.alreadyImported);
  }

  get areAllImportablePluggyCandidatesSelected(): boolean {
    const available = this.pluggyVisibleCandidates.filter((candidate) => this.isPluggyCandidateImportable(candidate) && !candidate.alreadyImported);
    return available.length > 0 && available.every((candidate) => candidate.selected);
  }

  get hasAvailablePluggyCandidates(): boolean {
    return this.pluggyVisibleCandidates.some((candidate) => this.isPluggyCandidateImportable(candidate) && !candidate.alreadyImported);
  }

  get importedPluggyCandidateCount(): number {
    return this.pluggyCandidates.filter((candidate) => candidate.alreadyImported).length;
  }

  toggleAllPluggyCandidates(): void {
    const select = !this.areAllImportablePluggyCandidatesSelected;
    const visibleIds = new Set(this.pluggyVisibleCandidates.map((candidate) => candidate.id));
    this.pluggyCandidates = this.pluggyCandidates.map((candidate) => !visibleIds.has(candidate.id) || !this.isPluggyCandidateImportable(candidate) || candidate.alreadyImported
      ? candidate
      : { ...candidate, selected: select });
  }

  get pluggyVisibleCandidates(): PluggyCandidate[] {
    const term = this.pluggySearchTerm.trim().toLocaleLowerCase('pt-BR');
    if (
      this.cachedPluggyCandidatesSource === this.pluggyCandidates &&
      this.cachedPluggySearchTerm === term &&
      this.cachedPluggyAccountId === this.pluggySelectedAccountId &&
      this.cachedPluggyMovementFilter === this.pluggyMovementFilter &&
      this.cachedPluggyImportedToggle === this.showImportedPluggyCandidates
    ) return this.cachedPluggyVisibleCandidates;

    this.cachedPluggyCandidatesSource = this.pluggyCandidates;
    this.cachedPluggySearchTerm = term;
    this.cachedPluggyAccountId = this.pluggySelectedAccountId;
    this.cachedPluggyMovementFilter = this.pluggyMovementFilter;
    this.cachedPluggyImportedToggle = this.showImportedPluggyCandidates;
    this.pluggyVisibleMovementLimit = 100;
    this.cachedPluggyVisibleCandidates = this.pluggyCandidates.filter((candidate) => {
      if (!this.showImportedPluggyCandidates && candidate.alreadyImported) return false;
      if (this.pluggyMovementFilter === 'expenses' && !(candidate.accountType === 'CREDIT' || candidate.direction === 'DEBIT')) return false;
      if (this.pluggyMovementFilter === 'income' && !(candidate.accountType === 'BANK' && candidate.direction === 'CREDIT')) return false;
      if (this.pluggySelectedAccountId && candidate.accountId !== this.pluggySelectedAccountId) return false;
      if (term && ![candidate.description, candidate.account, candidate.originalDescription].some((value) => value?.toLocaleLowerCase('pt-BR').includes(term))) return false;
      return true;
    });
    return this.cachedPluggyVisibleCandidates;
  }

  get pluggyVisibleCandidateDays(): PluggyCandidateDay[] {
    const visibleCandidates = this.pluggyVisibleCandidates;
    if (this.cachedPluggyDaysSource === visibleCandidates && this.cachedPluggyDaysLimit === this.pluggyVisibleMovementLimit) {
      return this.cachedPluggyVisibleDays;
    }
    this.cachedPluggyDaysSource = visibleCandidates;
    this.cachedPluggyDaysLimit = this.pluggyVisibleMovementLimit;
    const days = new Map<string, PluggyCandidateDay>();
    for (const candidate of visibleCandidates.slice(0, this.pluggyVisibleMovementLimit)) {
      const date = this.parsePluggyLocalDate(candidate.date);
      if (!date) continue;
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const dayNumber = String(date.getDate()).padStart(2, '0');
      const key = `${year}-${month}-${dayNumber}`;
      let group = days.get(key);
      if (!group) {
        const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'long' }).format(date);
        group = {
          key,
          day: String(date.getDate()),
          weekday: weekday.charAt(0).toLocaleUpperCase('pt-BR') + weekday.slice(1),
          candidates: []
        };
        days.set(key, group);
      }
      group.candidates.push(candidate);
    }
    this.cachedPluggyVisibleDays = Array.from(days.values());
    return this.cachedPluggyVisibleDays;
  }

  get remainingPluggyMovementCount(): number {
    return Math.max(0, this.pluggyVisibleCandidates.length - this.pluggyVisibleMovementLimit);
  }

  loadMorePluggyMovements(): void {
    this.pluggyVisibleMovementLimit += 100;
  }

  private parsePluggyLocalDate(value: string): Date | null {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    const date = dateOnly
      ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
      : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  get pluggyIncomeTotal(): number {
    this.calculatePluggyTotals();
    return this.cachedPluggyTotals.income;
  }

  get pluggyExpenseTotal(): number {
    this.calculatePluggyTotals();
    return this.cachedPluggyTotals.expense;
  }

  private calculatePluggyTotals(): void {
    const candidates = this.pluggyVisibleCandidates;
    if (this.cachedPluggyTotalsSource === candidates) return;
    this.cachedPluggyTotalsSource = candidates;
    this.cachedPluggyTotals = candidates.reduce((totals, candidate) => {
      if (this.isPluggyIncome(candidate)) totals.income += Math.abs(candidate.amount);
      else totals.expense += Math.abs(candidate.amount);
      return totals;
    }, { income: 0, expense: 0 });
  }

  isPluggyIncome(candidate: PluggyCandidate): boolean {
    return candidate.accountType === 'BANK' && candidate.direction === 'CREDIT';
  }

  formatSignedPluggyAmount(candidate: PluggyCandidate): string {
    const amount = this.formatPluggyAmount(Math.abs(candidate.amount));
    return `${this.isPluggyIncome(candidate) ? '+' : '−'}${amount}`;
  }

  get pluggyCardMappingSummary(): string {
    const creditAccounts = this.pluggyCreditAccounts;
    const linked = creditAccounts.filter((account) => !!this.pluggyCardMappings[account.id]).length;
    return `${linked}/${creditAccounts.length} cartões vinculados`;
  }

  get pluggyConnectionsHealthy(): boolean {
    return this.pluggyConnections.length > 0 && this.pluggyConnections.every((connection) =>
      ['SUCCESS', 'UPDATED'].includes(String(connection.status || '').toUpperCase())
    );
  }

  get pluggyConnectionStatusLabel(): string {
    return this.pluggyConnectionsHealthy ? 'Conectadas com sucesso' : 'Verifique o status da conexão';
  }

  get pluggyCreditAccounts(): PluggyAccount[] {
    return this.pluggyAccounts.filter((account) => account.type === 'CREDIT');
  }

  onPluggyPeriodChanged(): void {
    this.pluggyCandidates = [];
    this.pluggyError = '';
    if (this.pluggyPeriod === 'custom') {
      this.pluggyMessage = 'Escolha o intervalo de datas e aplique para consultar.';
      return;
    }
    void this.loadPluggyIncomeCandidates();
  }

  get pluggyDateRangeLabel(): string {
    if (!this.pluggyCustomDateFrom || !this.pluggyCustomDateTo) return 'Escolher intervalo de datas';
    return `${this.formatPluggyDate(this.pluggyCustomDateFrom)} - ${this.formatPluggyDate(this.pluggyCustomDateTo)}`;
  }

  applyPluggyDateRange(): void {
    if (!this.pluggyCustomDateFrom || !this.pluggyCustomDateTo) {
      this.pluggyError = 'Selecione a data inicial e final do intervalo.';
      return;
    }
    if (this.pluggyCustomDateFrom > this.pluggyCustomDateTo) {
      this.pluggyError = 'A data inicial deve ser anterior ou igual à data final.';
      return;
    }
    this.showPluggyDateRangePicker = false;
    this.pluggyError = '';
    this.pluggyCandidates = [];
    void this.loadPluggyIncomeCandidates();
  }

  private formatPluggyDate(value: string): string {
    const [year, month, day] = value.split('-');
    return `${day}/${month}/${year}`;
  }

  private resolvePluggyDateRange(): { dateFrom: string; dateTo: string } {
    const today = new Date();
    const todayIso = this.toLocalDateInput(today);
    const month = String(today.getMonth() + 1).padStart(2, '0');
    const currentMonthStart = today.getFullYear() + '-' + month + '-01';
    const currentMonthEnd = this.toLocalDateInput(new Date(today.getFullYear(), today.getMonth() + 1, 0));
    const previousMonthDate = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const previousMonthStart = previousMonthDate.getFullYear() + '-' + String(previousMonthDate.getMonth() + 1).padStart(2, '0') + '-01';
    const previousMonthEnd = this.toLocalDateInput(new Date(today.getFullYear(), today.getMonth(), 0));
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);

    switch (this.pluggyPeriod) {
      case 'yesterday': {
        const date = this.toLocalDateInput(yesterday);
        return { dateFrom: date, dateTo: date };
      }
      case 'last7Days': {
        const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
        return { dateFrom: this.toLocalDateInput(from), dateTo: todayIso };
      }
      case 'last30Days': {
        const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);
        return { dateFrom: this.toLocalDateInput(from), dateTo: todayIso };
      }
      case 'previousMonth':
        return { dateFrom: previousMonthStart, dateTo: previousMonthEnd };
      case 'custom':
        if (!this.pluggyCustomDateFrom || !this.pluggyCustomDateTo) {
          throw new Error('Escolha a data inicial e a data final do período personalizado.');
        }
        if (this.pluggyCustomDateFrom > this.pluggyCustomDateTo) {
          throw new Error('A data inicial precisa ser anterior à data final.');
        }
        return { dateFrom: this.pluggyCustomDateFrom, dateTo: this.pluggyCustomDateTo };
      default:
        return { dateFrom: currentMonthStart, dateTo: currentMonthEnd };
    }
  }

  private toLocalDateInput(date: Date): string {
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
  }

  get pluggyAvailableCards(): CreditCard[] {
    return this.cards;
  }

  async loadPluggyCardAccounts(): Promise<void> {
    if (!this.isPluggyOwner || this.isLoadingPluggyAccounts) return;
    this.isLoadingPluggyAccounts = true;
    this.pluggyMappingError = '';
    try {
      const token = await this.auth.getCurrentUserIdToken();
      const response = await fetch(`${this.pluggyApiUrl}/api/pluggy/accounts`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Não foi possível carregar as contas de cartão do Pluggy.');
      if (!this.pluggyAccounts.length) this.pluggyAccounts = data.accounts || [];
    } catch (error: any) {
      this.pluggyMappingError = error?.message || 'Não foi possível carregar as contas de cartão do Pluggy.';
    } finally {
      this.isLoadingPluggyAccounts = false;
    }
  }

  onPluggyCardMappingChange(accountId: string, cardId: string | number | null): void {
    const mappings = { ...this.pluggyCardMappings };
    if (cardId == null || cardId === '') delete mappings[accountId];
    else mappings[accountId] = String(cardId);
    this.pluggyCardMappings = mappings;
    this.pluggyMappingError = '';
    this.pluggyMappingFeedback = 'Salvando vínculo…';
    this.financeApi.savePluggyCardMappings(mappings).subscribe({
      next: () => { this.pluggyMappingFeedback = 'Vínculo salvo. As próximas importações usarão este cartão.'; },
      error: () => { this.pluggyMappingFeedback = ''; this.pluggyMappingError = 'Não foi possível salvar este vínculo. Tente novamente.'; }
    });
    this.pluggyCandidates = this.pluggyCandidates.map((candidate) => candidate.accountId === accountId
      ? { ...candidate, selected: false }
      : candidate);
  }

  isPluggyCandidateImportable(candidate: PluggyCandidate): boolean {
    return candidate.accountType === 'BANK' || !!this.pluggyCardMappings[candidate.accountId];
  }

  getPluggyCandidateKind(candidate: PluggyCandidate): string {
    if (candidate.accountType === 'CREDIT') {
      return candidate.installmentNumber && candidate.totalInstallments && candidate.totalInstallments > 1
        ? `Cartão · parcela ${candidate.installmentNumber}/${candidate.totalInstallments}`
        : 'Cartão · compra';
    }
    return candidate.direction === 'CREDIT' ? 'Entrada' : 'Despesa em conta';
  }

  formatPluggyAmount(amount: number): string {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(amount);
  }

  constructor(
    private readonly tagsService: TagsService,
    private readonly financeApi: FinanceApiService,
    private readonly auth: AuthService,
    private readonly exportService: ExportService
  ) {}

  ngOnInit(): void {
    this.subscription.add(this.auth.user$.subscribe((user) => {
      this.isPluggyOwner = user?.email?.toLowerCase() === 'bruno.fagundes.paixao@gmail.com' && user.emailVerified;
      if (this.isPluggyOwner) {
        if (this.integrationsOnly) {
          void this.loadPluggyConnections();
          void this.loadPluggyCardAccounts();
          if (!this.hasAutoLoadedPluggyMovements) {
            this.hasAutoLoadedPluggyMovements = true;
            void this.loadPluggyIncomeCandidates();
          }
        }
      }
    }));
    this.subscription.add(
      this.tagsService.tags$.subscribe({
        next: (tags) => {
          this.tags = tags;
          this.isLoading = false;
        },
        error: () => {
          this.isLoading = false;
          this.errorMessage = 'Não foi possível carregar as tags.';
        }
      })
    );

    // Mantém as listas locais atualizadas para contagem e cleanup.
    this.subscription.add(
      this.financeApi.getMonths().subscribe((months) => {
        this.months = months ?? [];
      })
    );
    this.subscription.add(
      this.financeApi.getCardLaunches().subscribe((launches) => {
        this.cardLaunches = launches ?? [];
      })
    );
    this.subscription.add(
      this.financeApi.getCards().subscribe((cards) => {
        this.cards = cards ?? [];
      })
    );
    this.subscription.add(
      this.financeApi.getPluggyCardMappings().subscribe((mappings) => {
        this.pluggyCardMappings = mappings ?? {};
      })
    );

    const currentYear = new Date().getFullYear();
    this.exportYearOptions = [];
    for (let y = currentYear - 2; y <= currentYear + 2; y += 1) {
      this.exportYearOptions.push(y);
    }
  }

  // ----------------------------------------------------------- Exportação

  exportLaunchesCsv(): void {
    const ctx = this.buildExportContext();
    this.exportService.downloadCsv(ctx);
  }

  exportLaunchesPdf(): void {
    const ctx = this.buildExportContext();
    this.exportService.openPrintablePdf(ctx);
  }

  exportDailyCsv(): void {
    const ctx = this.buildExportContext();
    this.exportService.downloadDailyCsv(ctx);
  }

  exportDailyPdf(): void {
    const ctx = this.buildExportContext();
    this.exportService.openDailyPrintablePdf(ctx);
  }

  async connectPluggyAccount(): Promise<void> {
    if (!this.isPluggyOwner || this.isConnectingPluggy) return;
    this.isConnectingPluggy = true;
    this.pluggyError = '';
    this.pluggyConnectErrorDetails = '';
    this.pluggyMessage = '';
    try {
      const token = await this.auth.getCurrentUserIdToken();
      const response = await fetch(`${this.pluggyApiUrl}/api/pluggy/connect-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.accessToken) throw new Error(data.error || 'Não foi possível iniciar a conexão com o Pluggy.');

      const widget = new PluggyConnect({
        connectToken: data.accessToken,
        includeSandbox: false,
        language: 'pt',
        onSuccess: async ({ item }) => {
          try {
            const currentToken = await this.auth.getCurrentUserIdToken();
            const saveResponse = await fetch(`${this.pluggyApiUrl}/api/pluggy/connections`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentToken}` },
              body: JSON.stringify({ itemId: item.id })
            });
            const saveData = await saveResponse.json().catch(() => ({}));
            if (!saveResponse.ok) throw new Error(saveData.error || 'Não foi possível salvar a conexão.');
            this.pluggyMessage = `${saveData.connection?.name || 'Instituição'} conectada ao Previsa.`;
            await this.loadPluggyConnections();
            await this.loadPluggyCardAccounts();
          } catch (error: any) {
            this.pluggyError = error?.message || 'A conexão foi feita, mas não foi possível registrá-la no Previsa.';
          } finally {
            this.isConnectingPluggy = false;
          }
        },
        onError: ({ message, code, data }) => {
          this.pluggyError = message || 'A Pluggy não conseguiu concluir a conexão.';
          const item = data?.item as any;
          this.pluggyConnectErrorDetails = [
            code ? `Código: ${code}` : '',
            item?.executionStatus ? `Status: ${item.executionStatus}` : '',
            item?.error?.code ? `Erro: ${item.error.code}` : '',
            item?.id ? `ID do item: ${item.id}` : ''
          ].filter(Boolean).join(' · ');
          console.warn('[pluggy] connection attempt failed', {
            code,
            itemId: item?.id,
            executionStatus: item?.executionStatus,
            errorCode: item?.error?.code
          });
          this.isConnectingPluggy = false;
        },
        onClose: () => { this.isConnectingPluggy = false; }
      });
      await widget.init();
    } catch (error: any) {
      this.pluggyError = error?.message || 'Não foi possível iniciar a conexão com o Pluggy.';
      this.isConnectingPluggy = false;
    }
  }

  private async loadPluggyConnections(): Promise<void> {
    if (!this.isPluggyOwner) return;
    try {
      const token = await this.auth.getCurrentUserIdToken();
      const response = await fetch(`${this.pluggyApiUrl}/api/pluggy/connections`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Não foi possível carregar suas conexões.');
      this.pluggyConnections = data.connections || [];
    } catch (error: any) {
      this.pluggyError = error?.message || 'Não foi possível carregar suas conexões Pluggy.';
    }
  }

  async loadPluggyIncomeCandidates(): Promise<void> {
    this.isLoadingPluggy = true;
    this.pluggyError = '';
    this.pluggyMessage = '';
    try {
      const range = this.resolvePluggyDateRange();
      const token = await this.auth.getCurrentUserIdToken();
      const response = await fetch(`${this.pluggyApiUrl}/api/pluggy/income-candidates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(range)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Não foi possível consultar o Meu Pluggy.');
      await this.updateImportedPluggyDescriptions(data.transactions || []);
      this.pluggyAccounts = data.accounts || [];
      const importKeys = new Set(await firstValueFrom(this.financeApi.getPluggyImportKeys().pipe(take(1))));
      const importedIds = new Set(this.months.flatMap((month) => (month.events || [])
        .map((event) => event.externalSourceId).filter((id): id is string => !!id)));
      this.cardLaunches.forEach((launch) => {
        if (launch.externalSourceId) importedIds.add(launch.externalSourceId);
      });
      this.pluggyCandidates = (data.transactions || []).map((transaction: PluggyCandidate) => ({
        ...transaction,
        alreadyImported: importedIds.has(transaction.id) || importKeys.has(`${transaction.accountId}:${transaction.id}`),
        selected: false
      }));
      this.pluggyMessage = this.pluggyCandidates.length
        ? this.pluggyCandidates.length + ' movimentação(ões) encontrada(s) de ' + range.dateFrom + ' a ' + range.dateTo + '. Associe as contas de cartão e revise o que deseja importar.'
        : 'Nenhuma movimentação encontrada nas conexões configuradas.';
    } catch (error: any) {
      this.pluggyError = error?.message || 'Não foi possível consultar o Meu Pluggy.';
    } finally {
      this.isLoadingPluggy = false;
    }
  }

  private async updateImportedPluggyDescriptions(candidates: PluggyCandidate[]): Promise<void> {
    const changedMonths = new Map<string, MonthDefinition>();
    const changedLaunches = new Map<string, CardLaunch>();
    for (const candidate of candidates) {
      const previousPipeLabel = candidate.description.replace(/\s*\|\s*/g, '|');
      const launch = this.cardLaunches.find((item) => item.externalSourceId === candidate.id);
      if (launch && previousPipeLabel !== candidate.description && launch.description === previousPipeLabel) {
        changedLaunches.set(String(launch.id), { ...launch, description: candidate.description.slice(0, 120) });
      }
      const date = new Date(candidate.date.slice(0, 10) + 'T00:00:00');
      if (Number.isNaN(date.getTime())) continue;
      const month = this.months.find((item) => item.year === date.getFullYear() && item.monthNumber === date.getMonth() + 1);
      if (!month) continue;
      const event = month.events.find((item) => item.externalSourceId === candidate.id);
      if (!event) continue;
      const generatedLabel = (candidate.originalDescription || candidate.description) + ' · ' + candidate.account;
      const isPreviousGeneratedLabel = event.label === generatedLabel.slice(0, 120);
      const isUnspacedPipeLabel = previousPipeLabel !== candidate.description && event.label === previousPipeLabel.slice(0, 120);
      if ((!isPreviousGeneratedLabel && !isUnspacedPipeLabel) || event.label === candidate.description) continue;
      month.events = month.events.map((item) => item.externalSourceId === candidate.id
        ? { ...item, label: candidate.description.slice(0, 120) }
        : item);
      changedMonths.set(month.key, month);
    }

    if (!changedMonths.size && !changedLaunches.size) return;
    try {
      await Promise.all([
        ...[...changedMonths.values()].map((month) => new Promise<void>((resolve, reject) => {
        this.financeApi.updateMonth(month).subscribe({ next: () => resolve(), error: reject });
        })),
        ...[...changedLaunches.values()].map((launch) => new Promise<void>((resolve, reject) => {
          this.financeApi.updateCardLaunch(launch).subscribe({ next: () => resolve(), error: reject });
        }))
      ]);
      this.months = this.months.map((month) => changedMonths.get(month.key) || month);
      this.cardLaunches = this.cardLaunches.map((launch) => changedLaunches.get(String(launch.id)) || launch);
    } catch {
      this.pluggyError = 'As movimentações foram consultadas, mas não foi possível atualizar algumas descrições antigas.';
    }
  }

  async importSelectedPluggyCandidates(): Promise<void> {
    const visibleIds = new Set(this.pluggyVisibleCandidates.map((candidate) => candidate.id));
    const selected = this.pluggyCandidates.filter((candidate) => visibleIds.has(candidate.id) && this.isPluggyCandidateImportable(candidate) && candidate.selected && !candidate.alreadyImported);
    if (!selected.length || this.isImportingPluggy) return;
    const eligibleDailyExpenses = selected.filter((candidate) => candidate.accountType === 'BANK' && candidate.direction === 'DEBIT');
    if (eligibleDailyExpenses.length > 0) {
      this.pendingPluggyImport = { selected, dailyCount: eligibleDailyExpenses.length };
      return;
    }
    await this.importPluggyCandidates(selected, false);
  }

  confirmPluggyImport(importAsDaily: boolean): void {
    const pending = this.pendingPluggyImport;
    this.pendingPluggyImport = null;
    if (!pending) return;
    void this.importPluggyCandidates([...pending.selected], importAsDaily);
  }

  cancelPluggyImport(): void {
    this.pendingPluggyImport = null;
  }

  private async importPluggyCandidates(selected: PluggyCandidate[], importAsDaily: boolean): Promise<void> {
    this.isImportingPluggy = true;
    this.pluggyError = '';
    try {
      const monthsToUpdate = new Map<string, MonthDefinition>();
      const cardLaunchWrites = new Map<string, CardLaunch>();
      let importedCount = 0;
      for (const candidate of selected) {
        if (candidate.accountType === 'CREDIT') {
          const cardId = this.pluggyCardMappings[candidate.accountId];
          if (!cardId || this.cardLaunches.some((launch) => launch.externalSourceId === candidate.id)) continue;

          const installments = Number(candidate.totalInstallments || 1);
          const currentInstallment = Number(candidate.installmentNumber || 1);
          const isInstallment = installments > 1 && installments <= 72 && currentInstallment >= 1 && currentInstallment <= installments;
          const seriesKey = isInstallment
            ? this.buildPluggyInstallmentKey(candidate, cardId, currentInstallment, installments)
            : '';
          const seriesId = isInstallment ? `pluggy-${this.stableHash(seriesKey)}` : undefined;
          const purchaseDate = candidate.purchaseDate || candidate.date;

          for (let number = currentInstallment; number <= (isInstallment ? installments : currentInstallment); number += 1) {
            const writeKey = `${seriesKey || candidate.id}:${number}`;
            const existingWrite = cardLaunchWrites.get(writeKey);
            const existingLaunch = existingWrite || this.cardLaunches.find((launch) => isInstallment
              ? launch.externalSeriesKey === seriesKey && launch.installmentNumber === number
              : launch.externalSourceId === candidate.id);
            const date = candidate.purchaseDate
              ? this.addMonthsToDate(purchaseDate, number - 1)
              : this.addMonthsToDate(candidate.date, number - currentInstallment);

            if (existingLaunch) {
              if (number === currentInstallment && !existingLaunch.externalSourceId) {
                cardLaunchWrites.set(writeKey, { ...existingLaunch, externalSourceId: candidate.id });
              }
              continue;
            }

            cardLaunchWrites.set(writeKey, {
              cardId,
              externalSourceId: number === currentInstallment ? candidate.id : undefined,
              externalSeriesKey: isInstallment ? seriesKey : undefined,
              amount: Number(candidate.amount.toFixed(2)),
              date,
              repeatMode: isInstallment ? 'installment' : 'single',
              seriesId,
              installmentNumber: isInstallment ? number : undefined,
              installmentTotal: isInstallment ? installments : undefined,
              account: candidate.account,
              description: candidate.description,
              notes: 'Importado do Meu Pluggy',
              tags: '',
              paid: false,
            });
            importedCount += 1;
          }
          continue;
        }

        const date = new Date(`${candidate.date.slice(0, 10)}T00:00:00`);
        if (Number.isNaN(date.getTime())) continue;
        const year = date.getFullYear();
        const monthNumber = date.getMonth() + 1;
        const key = `${year}-${String(monthNumber).padStart(2, '0')}`;
        let month = monthsToUpdate.get(key) || this.months.find((item) => item.year === year && item.monthNumber === monthNumber);
        if (!month) {
          month = {
            id: key, key, title: new Intl.DateTimeFormat('pt-BR', { month: 'long' }).format(date),
            year, monthNumber, openingBalance: 0, dailyFixedCost: 0, events: []
          };
        }
        if ((month.events || []).some((event) => event.externalSourceId === candidate.id)) continue;
        month.events = [...(month.events || []), {
          id: `pluggy-${candidate.id}`,
          externalSourceId: candidate.id,
          day: date.getDate(),
          label: candidate.description.slice(0, 120),
          amount: Number(candidate.amount.toFixed(2)),
          type: candidate.direction === 'CREDIT' ? 'income' : (importAsDaily && candidate.accountType === 'BANK' ? 'daily' : 'expense')
        }];
        importedCount += 1;
        monthsToUpdate.set(key, month);
      }
      await Promise.all([...monthsToUpdate.values()].map((month) => new Promise<void>((resolve, reject) => {
        this.financeApi.updateMonth(month).subscribe({ next: () => resolve(), error: reject });
      })));
      await Promise.all([...cardLaunchWrites.values()].map((launch) => new Promise<void>((resolve, reject) => {
        const save$ = launch.id == null
          ? this.financeApi.createCardLaunch(launch)
          : this.financeApi.updateCardLaunch(launch);
        save$.subscribe({
          next: (saved) => {
            this.cardLaunches = launch.id == null
              ? [saved, ...this.cardLaunches]
              : this.cardLaunches.map((item) => String(item.id) === String(saved.id) ? saved : item);
            resolve();
          },
          error: reject
        });
      })));
      await firstValueFrom(this.financeApi.markPluggyTransactionsImported(
        selected.map((candidate) => ({ accountId: candidate.accountId, transactionId: candidate.id }))
      ).pipe(take(1)));
      this.months = [...this.months.filter((month) => !monthsToUpdate.has(month.key)), ...monthsToUpdate.values()];
      const importedIds = new Set(selected.map((candidate) => candidate.id));
      this.pluggyCandidates = this.pluggyCandidates.map((candidate) => importedIds.has(candidate.id)
        ? { ...candidate, alreadyImported: true, selected: false }
        : candidate);
      this.pluggyMessage = `${importedCount} movimentação(ões) importada(s) no planejamento.`;
    } catch (error: any) {
      this.pluggyError = error?.message || 'Não foi possível salvar as entradas.';
    } finally {
      this.isImportingPluggy = false;
    }
  }

  private buildPluggyInstallmentKey(candidate: PluggyCandidate, cardId: string, number: number, total: number): string {
    const description = candidate.description.toLocaleLowerCase('pt-BR')
      .replace(/\b(?:parc(?:ela)?\s*)?\d{1,2}\s*(?:\/|de)\s*\d{1,2}\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const anchorDate = candidate.purchaseDate || this.addMonthsToDate(candidate.date, -(number - 1));
    return [candidate.accountId, cardId, description, candidate.amount.toFixed(2), total, anchorDate.slice(0, 7)].join('|');
  }

  private addMonthsToDate(dateValue: string, months: number): string {
    const source = new Date(`${dateValue.slice(0, 10)}T00:00:00`);
    if (Number.isNaN(source.getTime())) return dateValue.slice(0, 10);
    const day = source.getDate();
    const target = new Date(source.getFullYear(), source.getMonth() + months, 1);
    const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    target.setDate(Math.min(day, lastDay));
    return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  }

  private stableHash(value: string): string {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  get exportMonthLabel(): string {
    const opt = this.exportMonthOptions.find((o) => o.value === this.exportMonth);
    return `${opt?.label ?? ''} ${this.exportYear}`;
  }

  private buildExportContext() {
    return this.exportService.buildMonthExport(
      this.exportYear,
      this.exportMonth,
      this.months,
      this.cardLaunches,
      this.cards
    );
  }

  ngOnDestroy(): void {
    this.subscription.unsubscribe();
  }

  startEdit(tag: TagCatalogItem): void {
    this.editing = { originalName: tag.name, name: tag.name, color: tag.color };
    this.pendingDelete = null;
  }

  cancelEdit(): void {
    this.editing = null;
  }

  selectColor(color: string): void {
    if (this.editing) {
      this.editing.color = color;
    }
  }

  async confirmEdit(): Promise<void> {
    if (!this.editing) return;
    const newLabel = normalizeTagLabel(this.editing.name);
    if (!newLabel) {
      this.errorMessage = 'Informe um nome para a tag.';
      return;
    }

    const oldKey = normalizeTagName(this.editing.originalName);
    const newKey = normalizeTagName(newLabel);

    if (oldKey !== newKey && this.tags.some((t) => normalizeTagName(t.name) === newKey)) {
      this.errorMessage = `Já existe uma tag chamada "${newLabel}".`;
      return;
    }

    try {
      this.errorMessage = '';
      if (oldKey === newKey) {
        await this.tagsService.upsert({ name: newLabel, color: this.editing.color });
      } else {
        await this.tagsService.rename(this.editing.originalName, newLabel);
        await this.tagsService.upsert({ name: newLabel, color: this.editing.color });
      }
      this.editing = null;
    } catch (err) {
      console.error('[config] rename/upsert failed', err);
      this.errorMessage = 'Não foi possível salvar a tag.';
    }
  }

  // --------------------------------------------------------------------------
  // Exclusão com confirmação por senha + cleanup nos lançamentos.
  // --------------------------------------------------------------------------

  async requestDelete(tag: TagCatalogItem): Promise<void> {
    this.editing = null;
    const tagKey = normalizeTagName(tag.name);

    let affectedEventsCount = 0;
    for (const month of this.months) {
      for (const ev of month.events ?? []) {
        if (this.eventHasTag(ev.tags, tagKey)) {
          affectedEventsCount += 1;
        }
      }
    }
    let affectedLaunchesCount = 0;
    for (const launch of this.cardLaunches) {
      if (this.launchHasTag(launch.tags, tagKey)) {
        affectedLaunchesCount += 1;
      }
    }

    // Usuários que entraram via Google não têm senha — pula o passo.
    let passwordSkipped = true;
    try {
      passwordSkipped = !(await this.auth.hasPasswordProvider());
    } catch {
      passwordSkipped = false;
    }

    this.pendingDelete = {
      tag,
      affectedEventsCount,
      affectedLaunchesCount,
      passwordInput: '',
      passwordError: '',
      passwordSkipped,
      isProcessing: false
    };
  }

  cancelDelete(): void {
    if (this.pendingDelete?.isProcessing) return;
    this.pendingDelete = null;
  }

  async confirmDelete(): Promise<void> {
    if (!this.pendingDelete || this.pendingDelete.isProcessing) return;
    const state = this.pendingDelete;
    state.passwordError = '';

    if (!state.passwordSkipped) {
      const pwd = (state.passwordInput || '').trim();
      if (!pwd) {
        state.passwordError = 'Informe sua senha para confirmar.';
        return;
      }
      state.isProcessing = true;
      const ok = await this.auth.reauthenticateWithPassword(pwd);
      if (!ok) {
        state.isProcessing = false;
        state.passwordError = 'Senha incorreta. Tente novamente.';
        return;
      }
    } else {
      state.isProcessing = true;
    }

    try {
      this.errorMessage = '';
      await this.cleanupTagFromData(state.tag);
      await this.tagsService.remove(state.tag.name);
      this.pendingDelete = null;
    } catch (err) {
      console.error('[config] remove failed', err);
      state.isProcessing = false;
      state.passwordError = 'Não foi possível concluir a exclusão. Tente novamente.';
    }
  }

  trackByTagName(_index: number, item: TagCatalogItem): string {
    return normalizeTagName(item.name);
  }

  // --------------------------------------------------------------------------
  // Helpers internos
  // --------------------------------------------------------------------------

  private eventHasTag(tags: ReadonlyArray<string> | undefined, tagKey: string): boolean {
    if (!tags || !tagKey) return false;
    return tags.some((t) => normalizeTagName(t) === tagKey);
  }

  private launchHasTag(tagsCsv: string | undefined, tagKey: string): boolean {
    if (!tagsCsv || !tagKey) return false;
    return tagsCsv
      .split(',')
      .map((t) => normalizeTagName(t))
      .some((t) => t === tagKey);
  }

  /** Remove a tag de todos os eventos e lançamentos persistidos. */
  private async cleanupTagFromData(tag: TagCatalogItem): Promise<void> {
    const tagKey = normalizeTagName(tag.name);
    if (!tagKey) return;

    const monthsToUpdate: MonthDefinition[] = [];
    for (const month of this.months) {
      let touched = false;
      const newEvents = (month.events ?? []).map((ev) => {
        if (!this.eventHasTag(ev.tags, tagKey)) {
          return ev;
        }
        touched = true;
        const cleanedTags = (ev.tags ?? []).filter((t) => normalizeTagName(t) !== tagKey);
        return { ...ev, tags: cleanedTags };
      });
      if (touched) {
        monthsToUpdate.push({ ...month, events: newEvents });
      }
    }

    const launchesToUpdate: CardLaunch[] = [];
    for (const launch of this.cardLaunches) {
      if (!this.launchHasTag(launch.tags, tagKey)) {
        continue;
      }
      const cleanedTagsCsv = (launch.tags ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t && normalizeTagName(t) !== tagKey)
        .join(', ');
      launchesToUpdate.push({ ...launch, tags: cleanedTagsCsv });
    }

    const monthOps = monthsToUpdate.length
      ? forkJoin(monthsToUpdate.map((m) => this.financeApi.updateMonth(m).pipe(take(1))))
      : of([]);
    const launchOps = launchesToUpdate.length
      ? forkJoin(launchesToUpdate.map((l) => this.financeApi.updateCardLaunch(l).pipe(take(1))))
      : of([]);

    await Promise.all([monthOps.toPromise(), launchOps.toPromise()]);
  }
}
