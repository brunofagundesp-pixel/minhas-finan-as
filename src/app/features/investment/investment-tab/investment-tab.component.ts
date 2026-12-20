import { Component, OnDestroy, OnInit } from '@angular/core';
import { Observable, Subscription, combineLatest, forkJoin } from 'rxjs';

import { Budget } from '../../../core/models/budget.model';
import { normalizeTagName, normalizeTagLabel, TagCatalogItem } from '../../../core/models/tag.model';
import { BudgetCalculatorService, BudgetProgress } from '../../../core/services/budget-calculator.service';
import { BudgetsService } from '../../../core/services/budgets.service';
import { FinanceApiService, FinancialEvent, MonthDefinition, RecurrenceKind, SeriesDefinition, SeriesOccurrenceOverride } from '../../../core/services/finance-api.service';
import { TagsService } from '../../../core/services/tags.service';

interface InvestmentMonthSummary {
  key: string;
  label: string;
  year: number;
  monthNumber: number;
  income: number;
  investment: number;
  emergencyReserveInvestment: number;
  fixedCosts: number;
  savingsRate: number | null;
  remainingBalance: number;
}

interface InvestmentSource {
  id: string;
  monthKey: string;
  monthLabel: string;
  year: number;
  monthNumber: number;
  day: number;
  label: string;
  amount: number;
  withdrawn: number;
  available: number;
  tags?: string[];
}

interface InvestmentWithdrawalGoal {
  id: string;
  name: string;
  tagKey: string;
  invested: number;
  withdrawn: number;
  available: number;
  sources: InvestmentSource[];
}

@Component({
  selector: 'app-investment-tab',
  templateUrl: './investment-tab.component.html',
  styleUrls: ['./investment-tab.component.scss']
})
export class InvestmentTabComponent implements OnInit, OnDestroy {
  isLoading = true;
  errorMessage = '';
  investmentGoalProgresses: BudgetProgress[] = [];

  get monthSummaries(): InvestmentMonthSummary[] {
    const seen = new Map<string, InvestmentMonthSummary>();
    for (const s of this.allMonthSummaries) {
      if (s.year === this.selectedYear) {
        const existing = seen.get(s.key);
        if (!existing || (!existing.income && !existing.investment && (s.income || s.investment))) {
          seen.set(s.key, s);
        }
      }
    }
    return [...seen.values()]
      .filter((s) => s.income || s.investment)
      .sort((a, b) => b.monthNumber - a.monthNumber);
  }
  readonly savingsTargetPercent = 20;
  readonly emergencyTargetMonths = 6;
  readonly emergencyIdealMonths = 8;
  readonly savingsBarCeiling = 40;

  private readonly today = new Date();
  private readonly currentYear = this.today.getFullYear();
  private readonly subscription = new Subscription();
  private readonly monthNames = [
    'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
    'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'
  ];
  private readonly emergencyGoalName = normalizeTagName('reserva de emergência');
  private readonly defaultEmergencyGoalTagKeys = [
    normalizeTagName('reserva de emergência'),
    normalizeTagName('reserva de emergencia')
  ];
  private emergencyReserveGoalTagKeys = new Set<string>();
    private allMonthSummaries: InvestmentMonthSummary[] = [];
  private monthDefinitions: MonthDefinition[] = [];
  private seriesDefinitions: SeriesDefinition[] = [];
  private allInvestmentSources: InvestmentSource[] = [];
  private allWithdrawalGoals: InvestmentWithdrawalGoal[] = [];
  mobileFiltersOpen = false;
  selectedYear = this.currentYear;
  selectedMonthNumber = this.today.getMonth() + 1;
  availableYears: number[] = [];

  isWithdrawalModalOpen = false;
  isContributionDrawerOpen = false;
  isHistoryDrawerOpen = false;
  isMovementsDrawerOpen = false;
  movementsFilter: 'all' | 'income' | 'expense' | 'investment' | 'withdrawal' = 'all';
  movementsAllowedTypes: string[] = ['income', 'expense', 'investment', 'withdrawal'];
  movementsYear = this.currentYear;
  movementsMonth = this.today.getMonth() + 1;
  selectedWithdrawalGoalId = '';
  withdrawalAmountInput = '';
  withdrawalAmount: number | null = null;
  withdrawalDate = '';
  withdrawalError = '';
  withdrawalFeedback = '';
  isSavingWithdrawal = false;

  contributionAmountInput = '';
  contributionAmount: number | null = null;
  contributionDescription = 'Aporte mensal';
  contributionStartDate = '';
  contributionRecurrenceKind: RecurrenceKind = 'single';
  contributionInstallments = 12;
  contributionTag = '';
  availableTags: TagCatalogItem[] = [];
  isCreatingContributionTag = false;
  newContributionTagInput = '';
  isSavingContribution = false;
  contributionError = '';
  contributionFeedback = '';
  collapsedSections = new Set<string>();

  constructor(
    private readonly financeApi: FinanceApiService,
    private readonly budgetsService: BudgetsService,
    private readonly calculator: BudgetCalculatorService,
    private readonly tagsService: TagsService
  ) {}

  ngOnInit(): void {
    this.contributionStartDate = this.getTodayInputDate();
    this.subscription.add(
      this.tagsService.tags$.subscribe((tags) => {
        this.availableTags = tags;
      })
    );

    this.subscription.add(
            combineLatest([
        this.financeApi.getMonths({ fromYear: new Date().getFullYear() - 1 }),
        this.budgetsService.budgets$,
        this.financeApi.getCards(),
        this.financeApi.getCardLaunches(),
        this.financeApi.getSeries()
      ]).subscribe({
        next: ([months, budgets, cards, cardLaunches, series]) => {
          const investmentBudgets = (budgets ?? []).filter((budget) => budget.scope === 'investment');
          this.emergencyReserveGoalTagKeys = this.resolveEmergencyReserveGoalTagKeys(investmentBudgets as Budget[]);
          this.seriesDefinitions = series ?? [];
          this.monthDefinitions = months ?? [];
          const enrichedMonths = this.enrichMonthsWithSeries(months ?? []);
          this.allInvestmentSources = this.buildInvestmentSources(enrichedMonths);
          this.allWithdrawalGoals = this.buildWithdrawalGoals(investmentBudgets as Budget[], this.allInvestmentSources);
          this.allMonthSummaries = this.buildMonthSummaries(enrichedMonths);
          this.availableYears = this.buildAvailableYears(this.allMonthSummaries);
          if (!this.availableYears.includes(this.selectedYear) && this.selectedYear !== this.currentYear) {
            this.selectedYear = this.currentYear;
          }
          this.investmentGoalProgresses = this.calculator.computeAll(investmentBudgets as Budget[], {
            months: months ?? [],
            cardLaunches: cardLaunches ?? [],
            cards: cards ?? [],
            now: this.today
          });
          this.isLoading = false;
        },
        error: () => {
          this.errorMessage = 'Não foi possível carregar os dados de investimentos.';
          this.isLoading = false;
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.subscription.unsubscribe();
  }

  get currentMonthSummary(): InvestmentMonthSummary {
    const currentYear = this.today.getFullYear();
    const currentMonth = this.today.getMonth() + 1;
    return this.allMonthSummaries.find(
      (summary) => summary.year === currentYear && summary.monthNumber === currentMonth
    ) ?? this.buildCurrentMonthFallback(currentYear, currentMonth);
  }

  get selectedMonthSummary(): InvestmentMonthSummary {
    return this.allMonthSummaries.find(
      (summary) => summary.year === this.selectedYear && summary.monthNumber === this.selectedMonthNumber
    ) ?? this.buildCurrentMonthFallback(this.selectedYear, this.selectedMonthNumber);
  }

  get monthName(): string {
    return this.monthNames[this.selectedMonthNumber - 1] ?? '';
  }

  get monthNamesList(): string[] {
    return this.monthNames;
  }

  get averageSavingsRate(): number | null {
    const validRates = this.monthSummaries
      .map((summary) => summary.savingsRate)
      .filter((rate): rate is number => rate !== null);

    if (validRates.length === 0) {
      return null;
    }

    const total = validRates.reduce((sum, rate) => sum + rate, 0);
    return total / validRates.length;
  }

  get totalInvested(): number {
    return this.allMonthSummaries.reduce((sum, summary) => sum + summary.investment, 0);
  }

  get emergencyReserveAmount(): number {
    return this.allMonthSummaries.reduce((sum, summary) => sum + summary.emergencyReserveInvestment, 0);
  }

  get fixedMonthlyCostEstimate(): number {
    const withCosts = this.allMonthSummaries.filter((summary) => summary.fixedCosts > 0);
    if (!withCosts.length) {
      return 0;
    }

    const total = withCosts.reduce((sum, summary) => sum + summary.fixedCosts, 0);
    return total / withCosts.length;
  }

  get emergencyTargetAmount(): number {
    return this.fixedMonthlyCostEstimate * this.emergencyTargetMonths;
  }

  get emergencyIdealAmount(): number {
    return this.fixedMonthlyCostEstimate * this.emergencyIdealMonths;
  }

  get emergencyProgressIdeal(): number {
    if (this.emergencyIdealAmount <= 0) {
      return 0;
    }
    return Math.min(1, this.emergencyReserveAmount / this.emergencyIdealAmount);
  }

  get emergencyCoverageMonths(): number {
    if (this.fixedMonthlyCostEstimate <= 0) {
      return 0;
    }

    return this.emergencyReserveAmount / this.fixedMonthlyCostEstimate;
  }

  get emergencyProgress(): number {
    if (this.emergencyTargetAmount <= 0) {
      return 0;
    }

    return Math.min(1, this.emergencyReserveAmount / this.emergencyTargetAmount);
  }

  get emergencyShortfall(): number {
    return Math.max(0, this.emergencyTargetAmount - this.emergencyReserveAmount);
  }

  get suggestedEmergencyContribution(): number {
    if (this.emergencyShortfall <= 0) {
      return 0;
    }

    return this.emergencyShortfall / 12;
  }

  get emergencySuggestionMessage(): string {
    if (this.fixedMonthlyCostEstimate <= 0) {
      return 'Ainda não há dados suficientes de gastos fixos para sugerir uma meta confiável.';
    }

    const coverage = this.emergencyCoverageMonths;
    if (coverage >= this.emergencyTargetMonths) {
      return `Reserva saudável: você já cobre cerca de ${coverage.toFixed(1).replace('.', ',')} meses de custo fixo.`;
    }
    if (coverage >= 3) {
      return `Boa evolução: você cobre ${coverage.toFixed(1).replace('.', ',')} meses. Foque em chegar a ${this.emergencyTargetMonths} meses.`;
    }
    return `Alerta de previsibilidade: hoje a reserva cobre ${coverage.toFixed(1).replace('.', ',')} meses. Priorize aportes até atingir ${this.emergencyTargetMonths} meses.`;
  }

  get emergencySuggestionTone(): 'good' | 'warning' | 'risk' | 'neutral' {
    if (this.fixedMonthlyCostEstimate <= 0) {
      return 'neutral';
    }
    if (this.emergencyCoverageMonths >= this.emergencyTargetMonths) {
      return 'good';
    }
    if (this.emergencyCoverageMonths >= 3) {
      return 'warning';
    }
    return 'risk';
  }

  get historyLabel(): string {
    return `Histórico de ${this.selectedYear}`;
  }

  get canGoPreviousYear(): boolean {
    return this.availableYears.includes(this.selectedYear - 1);
  }

  get canGoNextYear(): boolean {
    return this.availableYears.includes(this.selectedYear + 1);
  }

  get currentMonthInvestment(): number {
    return this.currentMonthSummary.investment;
  }

  get selectedMonthInvestment(): number {
    return this.selectedMonthSummary.investment;
  }

  get selectedMonthSavingsRate(): number | null {
    return this.selectedMonthSummary.savingsRate;
  }

  get currentMonthIncome(): number {
    return this.currentMonthSummary.income;
  }

  get currentMonthLabel(): string {
    const months = [
      'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
      'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'
    ];
    return `${months[this.today.getMonth()]} de ${this.today.getFullYear()}`;
  }

  get currentMonthTotalIncome(): number {
    const currentYear = this.today.getFullYear();
    const currentMonth = this.today.getMonth() + 1;
    const month = this.monthDefinitions.find(
      (m) => m.year === currentYear && m.monthNumber === currentMonth
        );
    if (!month) {
      return this.currentMonthSummary.income;
    }
        const evs = this.getMonthEvents(month);

    let total = 0;
    for (const event of evs) {
      if (event.type !== 'income' || event.suppressed === true || this.isInvestmentWithdrawal(event)) {
        continue;
      }
      total += this.safeNumber(event.amount);
    }
    return Number(total.toFixed(2));
  }

  get projectedTwentyPercent(): number {
    return Number((this.currentMonthTotalIncome * 0.2).toFixed(2));
  }

  get projectedThirtyPercent(): number {
    return Number((this.currentMonthTotalIncome * 0.3).toFixed(2));
  }

  get currentMonthSavingsGap(): number | null {
    if (this.currentMonthIncome <= 0) {
      return null;
    }

    const targetAmount = this.currentMonthIncome * (this.savingsTargetPercent / 100);
    return targetAmount - this.currentMonthInvestment;
  }

  get currentMonthSavingsRate(): number | null {
    return this.currentMonthSummary.savingsRate;
  }

  formatCurrency(value: number): string {
    return this.safeNumber(value).toLocaleString('pt-BR', {
      style: 'currency',
      currency: 'BRL',
      maximumFractionDigits: 2
    });
  }

  formatPercent(value: number | null): string {
    if (value === null || !Number.isFinite(value)) {
      return '—';
    }

    return `${value.toFixed(1).replace('.', ',')}%`;
  }

  savingsTargetLabel(rate: number | null): string {
    if (rate === null) {
      return 'Sem receita registrada ainda';
    }

    if (rate >= 20) {
      return 'Acima da referência inicial de 20%';
    }

    if (rate >= 10) {
      return 'Na faixa mínima saudável';
    }

    return 'Abaixo da referência sugerida';
  }

  rentabilitySourceHint(): string {
    return 'Rentabilidade real depende de cotações do ativo e do saldo atual de mercado.';
  }

  trackByMonth(_index: number, item: InvestmentMonthSummary): string {
    return item.key;
  }

  trackByGoal(_index: number, item: BudgetProgress): string {
    return item.budget.id;
  }

  getGoalProgressWidth(progress: BudgetProgress): string {
    return `${(Math.min(1, Math.max(0, progress.percent)) * 100).toFixed(1)}%`;
  }

  getEmergencyProgressWidth(): string {
    return `${(this.emergencyProgress * 100).toFixed(1)}%`;
  }

  get registeredMonthsCount(): number {
    return this.allMonthSummaries.filter((summary) => summary.income || summary.investment).length;
  }

  get averageMonthlyInvestment(): number {
    const months = this.allMonthSummaries.filter((summary) => summary.investment > 0);
    if (!months.length) {
      return 0;
    }

    return months.reduce((sum, summary) => sum + summary.investment, 0) / months.length;
  }

  get currentMonthInvestmentTrend(): 'up' | 'down' | 'flat' | 'none' {
    const average = this.averageMonthlyInvestment;
    if (average <= 0) {
      return 'none';
    }
    if (this.currentMonthInvestment > average) {
      return 'up';
    }
    if (this.currentMonthInvestment < average) {
      return 'down';
    }
    return 'flat';
  }

  get currentMonthInvestmentTrendLabel(): string {
    switch (this.currentMonthInvestmentTrend) {
      case 'up':
        return 'Acima da média';
      case 'down':
        return 'Abaixo da média';
      case 'flat':
        return 'Na média';
      default:
        return 'Sem média ainda';
    }
  }

  get currentSavingsStatus(): 'good' | 'warning' | 'low' | 'neutral' {
    return this.getSavingsStatus(this.currentMonthSavingsRate);
  }

  get currentSavingsStatusLabel(): string {
    return this.getSavingsStatusLabel(this.currentMonthSavingsRate);
  }

  get savingsTargetMarkerLeft(): string {
    return `${((this.savingsTargetPercent / this.savingsBarCeiling) * 100).toFixed(1)}%`;
  }

  getSavingsStatus(rate: number | null): 'good' | 'warning' | 'low' | 'neutral' {
    if (rate === null || !Number.isFinite(rate)) {
      return 'neutral';
    }
    if (rate >= this.savingsTargetPercent) {
      return 'good';
    }
    if (rate >= 10) {
      return 'warning';
    }
    return 'low';
  }

  getSavingsStatusLabel(rate: number | null): string {
    switch (this.getSavingsStatus(rate)) {
      case 'good':
        return 'Meta atingida';
      case 'warning':
        return 'Faixa mínima';
      case 'low':
        return 'Abaixo da meta';
      default:
        return 'Sem dados';
    }
  }

  getSavingsProgressWidth(rate: number | null): string {
    if (rate === null || !Number.isFinite(rate)) {
      return '0%';
    }

    const ratio = Math.min(1, Math.max(0, rate / this.savingsBarCeiling));
    return `${(ratio * 100).toFixed(1)}%`;
  }

  get emergencySuggestionLabel(): string {
    switch (this.emergencySuggestionTone) {
      case 'good':
        return 'Saudável';
      case 'warning':
        return 'Em evolução';
      case 'risk':
        return 'Atenção';
      default:
        return 'Sem dados';
    }
  }

  get emergencyRingColor(): string {
    switch (this.emergencySuggestionTone) {
      case 'good':
        return '#0f9f78';
      case 'warning':
        return '#d97706';
      case 'risk':
        return '#e3516e';
      default:
        return '#2d6cdf';
    }
  }

  getEmergencyRingBackground(): string {
    const percent = Math.max(0, Math.min(100, this.emergencyProgress * 100));
    const track = 'rgba(148, 161, 198, 0.28)';
    return `conic-gradient(${this.emergencyRingColor} 0% ${percent}%, ${track} ${percent}% 100%)`;
  }

  get historyMaxValue(): number {
    return this.monthSummaries.reduce(
      (max, summary) => Math.max(max, summary.income, summary.investment),
      0
    );
  }

  getHistoryBarWidth(value: number): string {
    const max = this.historyMaxValue;
    if (max <= 0) {
      return '0%';
    }

    return `${((Math.max(0, value) / max) * 100).toFixed(1)}%`;
  }

  getGoalRemaining(progress: BudgetProgress): number {
    return Math.max(0, progress.budget.amount - progress.spent);
  }

  get withdrawalGoals(): InvestmentWithdrawalGoal[] {
    return this.allWithdrawalGoals;
  }

  get hasWithdrawableInvestments(): boolean {
    return this.allWithdrawalGoals.some((goal) => goal.available > 0);
  }

  get selectedWithdrawalGoal(): InvestmentWithdrawalGoal | undefined {
    return this.allWithdrawalGoals.find((goal) => goal.id === this.selectedWithdrawalGoalId);
  }

  openContributionDrawer(): void {
    this.isContributionDrawerOpen = true;
    this.contributionError = '';
    this.contributionFeedback = '';
  }

  closeContributionDrawer(): void {
    this.isContributionDrawerOpen = false;
    this.contributionError = '';
    this.isSavingContribution = false;
  }

  openWithdrawalModal(): void {
    const availableGoals = this.allWithdrawalGoals.filter((goal) => goal.available > 0);
    if (!availableGoals.length) {
      this.withdrawalFeedback = '';
      this.errorMessage = 'Nenhum objetivo de investimento com saldo disponível para resgate.';
      return;
    }

    this.isWithdrawalModalOpen = true;
    this.selectedWithdrawalGoalId = availableGoals[0].id;
    this.withdrawalAmountInput = '';
    this.withdrawalAmount = null;
    this.withdrawalDate = this.getTodayInputDate();
    this.withdrawalError = '';
  }

  closeWithdrawalModal(): void {
    this.isWithdrawalModalOpen = false;
    this.withdrawalAmountInput = '';
    this.withdrawalAmount = null;
    this.withdrawalDate = '';
    this.withdrawalError = '';
    this.isSavingWithdrawal = false;
  }

  onWithdrawalGoalChange(): void {
    this.withdrawalError = '';
    this.withdrawalAmountInput = '';
    this.withdrawalAmount = null;
  }

  onWithdrawalAmountInputChange(rawValue: string): void {
    const masked = this.maskCurrencyFromDigits(rawValue);
    this.withdrawalAmountInput = masked.display;
    this.withdrawalAmount = masked.amount;
  }

  submitWithdrawal(): void {
    if (this.isSavingWithdrawal) {
      return;
    }

    this.withdrawalError = '';
    const goal = this.selectedWithdrawalGoal;
    if (!goal) {
      this.withdrawalError = 'Selecione o objetivo que deseja resgatar.';
      return;
    }

    const amount = this.withdrawalAmount;
    if (amount === null || Number.isNaN(amount) || amount <= 0) {
      this.withdrawalError = 'Informe um valor válido para o resgate.';
      return;
    }

    if (amount > goal.available) {
      this.withdrawalError = `O valor máximo disponível para resgate é ${this.formatCurrency(goal.available)}.`;
      return;
    }

    if (!this.withdrawalDate) {
      this.withdrawalError = 'Informe a data do resgate.';
      return;
    }

    const parsedDate = new Date(`${this.withdrawalDate}T00:00:00`);
    if (Number.isNaN(parsedDate.getTime())) {
      this.withdrawalError = 'Data inválida para o resgate.';
      return;
    }

    const targetMonth = this.ensureMonthForDate(parsedDate);
    if (!targetMonth) {
      this.withdrawalError = 'Não foi possível encontrar o mês da data escolhida.';
      return;
    }

    const amountRounded = Number(amount.toFixed(2));
    const allocations = this.allocateWithdrawal(goal, amountRounded);
    if (!allocations.length) {
      this.withdrawalError = 'Não foi possível identificar os aportes para o resgate.';
      return;
    }

    const newEvents = allocations.map(({ source, amount: take }) =>
      this.createWithdrawalEvent(source, goal, take, parsedDate)
    );

    const previousEvents = [...targetMonth.events];
    targetMonth.events = [...targetMonth.events, ...newEvents];

    this.isSavingWithdrawal = true;

    this.financeApi.updateMonth(targetMonth).subscribe({
      next: () => {
        this.isSavingWithdrawal = false;
        this.withdrawalFeedback = `Resgate de ${this.formatCurrency(amountRounded)} de ${goal.name} registrado em ${this.formatDateLabel(parsedDate)}.`;
        this.closeWithdrawalModal();
      },
      error: () => {
        targetMonth.events = previousEvents;
        this.isSavingWithdrawal = false;
        this.withdrawalError = 'Não foi possível registrar o resgate no backend.';
      }
    });
  }

  isSectionCollapsed(key: string): boolean {
    return this.collapsedSections.has(key);
  }

  trackByIndex(index: number): number {
    return index;
  }

  trackByDay(index: number, group: { day: number; items: any[] }): number {
    return group.day;
  }

  movementAvatarClass(item: { type: string; amount: number; complement?: string }): string {
    if (item.complement && (item.type === 'investment' || item.type === 'withdrawal')) return 'movement-avatar movement-avatar--objective';
    if (item.type === 'investment') return 'movement-avatar movement-avatar--investment';
    if (item.type === 'withdrawal') return 'movement-avatar movement-avatar--withdrawal';
    if (item.type === 'expense' || item.type === 'daily') return 'movement-avatar movement-avatar--negative';
    if (item.type === 'income') return 'movement-avatar movement-avatar--positive';
    return item.amount >= 0 ? 'movement-avatar movement-avatar--positive' : 'movement-avatar movement-avatar--negative';
  }

  movementHasObjective(item: { complement?: string }): boolean {
    return !!item.complement;
  }

  movementArrowUp(item: { type: string; amount: number }): boolean {
    return item.type === 'income' || item.type === 'investment';
  }

  toggleSection(key: string): void {
    if (this.collapsedSections.has(key)) {
      this.collapsedSections.delete(key);
    } else {
      this.collapsedSections.add(key);
    }
  }

  openHistoryDrawer(): void {
    this.isHistoryDrawerOpen = true;
  }

  closeHistoryDrawer(): void {
    this.isHistoryDrawerOpen = false;
  }

  openMovementsDrawer(initialFilter: 'all' | 'income' | 'expense' | 'investment' | 'withdrawal' = 'all', allowedTypes: string[] = ['income', 'expense', 'investment', 'withdrawal']): void {
    this.movementsFilter = initialFilter;
    this.movementsAllowedTypes = allowedTypes;
    this.movementsYear = this.selectedYear;
    this.movementsMonth = this.selectedMonthNumber;
    this.isMovementsDrawerOpen = true;
  }

  closeMovementsDrawer(): void {
    this.isMovementsDrawerOpen = false;
  }

  get movementsMonthLabel(): string {
    return `${this.monthNames[this.movementsMonth - 1]} de ${this.movementsYear}`;
  }

  get canGoPreviousMovementsMonth(): boolean {
    return true;
  }

  get canGoNextMovementsMonth(): boolean {
    return true;
  }

  goToPreviousMovementsMonth(): void {
    if (this.movementsMonth === 1) {
      this.movementsMonth = 12;
      this.movementsYear -= 1;
    } else {
      this.movementsMonth -= 1;
    }
  }

  goToNextMovementsMonth(): void {
    if (this.movementsMonth === 12) {
      this.movementsMonth = 1;
      this.movementsYear += 1;
    } else {
      this.movementsMonth += 1;
    }
  }

  private isWithdrawalEvent(event: any): boolean {
    return event.type === 'income' && !!event.investmentSourceEventId && event.suppressed !== true;
  }

  get movementsItems(): Array<{ day: number; type: string; label: string; complement: string; amount: number; isWithdrawal: boolean }> {
    const items: Array<{ day: number; type: string; label: string; complement: string; amount: number; isWithdrawal: boolean }> = [];
    for (const month of this.monthDefinitions) {
      if (month.year !== this.movementsYear || month.monthNumber !== this.movementsMonth) {
        continue;
      }
      for (const event of month.events ?? []) {
        if (event.suppressed === true) continue;
        const isW = this.isWithdrawalEvent(event);
        let type: string = event.type;
        if (isW) type = 'withdrawal';
        if (!this.movementsAllowedTypes.includes(type)) continue;
        if (this.movementsFilter !== 'all' && this.movementsFilter !== type) continue;
        if (!['income','expense','investment','withdrawal'].includes(type)) continue;
        items.push({
          day: event.day,
          type,
          label: event.label || (type === 'withdrawal' ? 'Resgate de investimento' : type),
          complement: (event.tags && event.tags.length) ? event.tags.join(', ') : '',
          amount: this.safeNumber(event.amount),
          isWithdrawal: isW
        });
      }
    }
    return items.sort((a, b) => b.day - a.day);
  }

  get movementsGroupedByDay(): Array<{ day: number; items: any[] }> {
    const groups: { [key: number]: any[] } = {};
    for (const item of this.movementsItems) {
      if (!groups[item.day]) groups[item.day] = [];
      groups[item.day].push(item);
    }
    return Object.keys(groups)
      .map((d) => ({ day: Number(d), items: groups[Number(d)] }))
      .sort((a, b) => b.day - a.day);
  }

  get movementsTotal(): number {
    return Number(this.movementsItems.reduce((s, i) => s + i.amount, 0).toFixed(2));
  }

  get currentMonthWithdrawals(): Array<{ day: number; amount: number; label: string }> {
    const summary = this.currentMonthSummary;
    const result: Array<{ day: number; amount: number; label: string }> = [];
    for (const month of this.monthDefinitions) {
      if (month.year !== summary.year || month.monthNumber !== summary.monthNumber) {
        continue;
      }
      for (const event of month.events ?? []) {
        if (event.type !== 'income' || !event.investmentSourceEventId || event.suppressed === true) {
          continue;
        }
        result.push({
          day: event.day,
          amount: this.safeNumber(event.amount),
          label: event.label || 'Resgate de investimento'
        });
      }
    }
    return result.sort((a, b) => b.day - a.day);
  }

  onContributionAmountInputChange(rawValue: string): void {
    const masked = this.maskCurrencyFromDigits(rawValue);
    this.contributionAmountInput = masked.display;
    this.contributionAmount = masked.amount;
  }

  setContributionRecurrence(kind: RecurrenceKind): void {
    this.contributionRecurrenceKind = kind;
    const installments = Number(this.contributionInstallments);
    if (kind === 'installment' && (!Number.isInteger(installments) || installments < 1)) {
      this.contributionInstallments = 12;
    }
  }

  startCreatingContributionTag(): void {
    this.isCreatingContributionTag = true;
    this.newContributionTagInput = '';
  }

  cancelCreatingContributionTag(): void {
    this.isCreatingContributionTag = false;
    this.newContributionTagInput = '';
  }

  async confirmCreatingContributionTag(): Promise<void> {
    const label = normalizeTagLabel(this.newContributionTagInput);
    if (!label) {
      return;
    }

    await this.tagsService.upsert({ name: label, color: '' });
    this.contributionTag = label;
    this.newContributionTagInput = '';
    this.isCreatingContributionTag = false;
  }

  submitContribution(): void {
    if (this.isSavingContribution) {
      return;
    }

    this.contributionError = '';

    const amount = this.contributionAmount;
    if (amount === null || Number.isNaN(amount) || amount <= 0) {
      this.contributionError = 'Informe um valor válido para o aporte.';
      return;
    }

    if (!this.contributionStartDate) {
      this.contributionError = 'Informe a data do primeiro aporte.';
      return;
    }

    const parsedDate = new Date(`${this.contributionStartDate}T00:00:00`);
    if (Number.isNaN(parsedDate.getTime())) {
      this.contributionError = 'Data inválida para o aporte.';
      return;
    }

    const recurrenceKind = this.contributionRecurrenceKind;
    const installments = recurrenceKind === 'installment' ? Number(this.contributionInstallments) : 1;
    if (recurrenceKind === 'installment' && (!Number.isInteger(installments) || installments < 1)) {
      this.contributionError = 'Informe uma quantidade de parcelas válida.';
      return;
    }

    const amountRounded = Number(amount.toFixed(2));
    const label = normalizeTagLabel(this.contributionDescription) || 'Aporte mensal';
    const tags = this.contributionTag ? [this.contributionTag] : undefined;
    const day = parsedDate.getDate();
    const seriesId = recurrenceKind !== 'single' ? this.generateEventId() : undefined;
    const seriesOccurrences = recurrenceKind === 'installment' ? installments : null;

    const targetMonths = this.buildContributionMonths(parsedDate, recurrenceKind, installments);
    if (!targetMonths.length) {
      this.contributionError = 'Não foi possível encontrar os meses do aporte.';
      return;
    }

    const previousSnapshots = targetMonths.map((month) => ({ month, events: [...month.events] }));

    for (const month of targetMonths) {
      const event: FinancialEvent = {
        id: this.generateEventId(),
        day,
        label,
        amount: amountRounded,
        type: 'investment',
        tags,
        seriesId,
        recurrenceKind,
        repeatMode: seriesId ? 'monthly' : undefined,
        seriesOccurrences: seriesId ? seriesOccurrences : undefined,
        paid: true
      };
      month.events = [...month.events, event];
    }

    this.isSavingContribution = true;

    const saveOps: Observable<unknown>[] = targetMonths.map((month) => this.financeApi.updateMonth(month));

    if (seriesId) {
      const monthKey = `${parsedDate.getFullYear()}-${String(parsedDate.getMonth() + 1).padStart(2, '0')}`;
      const now = new Date().toISOString();
      const series: SeriesDefinition = {
        id: seriesId,
        label,
        amount: amountRounded,
        type: 'investment',
        day,
        repeatMode: 'monthly',
        recurrenceKind,
        seriesOccurrences,
        tags: tags?.length ? tags : undefined,
        isActive: true,
        createdInMonthKey: monthKey,
        createdAt: now,
        updatedAt: now
      };
      saveOps.push(this.financeApi.saveSeries(series));
    }

    forkJoin(saveOps).subscribe({
      next: () => {
        this.isSavingContribution = false;
        this.contributionFeedback = `Aporte de ${this.formatCurrency(amountRounded)} registrado.`;
        this.contributionAmountInput = '';
        this.contributionAmount = null;
        setTimeout(() => { this.contributionFeedback = ''; }, 4000);
      },
      error: () => {
        for (const { month, events } of previousSnapshots) {
          month.events = events;
        }
        this.isSavingContribution = false;
        this.contributionError = 'Não foi possível registrar o aporte.';
      }
    });
  }

  setSelectedYear(year: number): void {
    if (this.selectedYear === year) {
      return;
    }

    this.selectedYear = year;
  }

  goToPreviousYear(): void {
    if (!this.canGoPreviousYear) {
      return;
    }

    this.setSelectedYear(this.selectedYear - 1);
  }

  goToNextYear(): void {
    if (!this.canGoNextYear) {
      return;
    }

    this.setSelectedYear(this.selectedYear + 1);
  }

  private buildMonthSummaries(months: MonthDefinition[]): InvestmentMonthSummary[] {
    const investmentEventById = new Map<string, FinancialEvent>();
    for (const month of months) {
      for (const event of month.events ?? []) {
        if (event.type === 'investment' && event.id && event.suppressed !== true) {
          investmentEventById.set(event.id, event);
        }
      }
    }

    const summaries = [...months]
      .sort((a, b) => b.year - a.year || b.monthNumber - a.monthNumber)
      .map((month) => {
        const income = this.sumIncomeExcludingWithdrawals(month.events);
        const investment = this.sumNetInvestments(month.events, investmentEventById);
        const emergencyReserveInvestment = this.sumEmergencyReserveNetInvestments(month.events, investmentEventById);
        const fixedCosts = this.computeFixedCosts(month);
        const remainingBalance = income - investment - this.sumEvents(month.events, 'expense') - this.sumEvents(month.events, 'daily');

        return {
          key: month.key,
          label: `${month.title} ${month.year}`,
          year: month.year,
          monthNumber: month.monthNumber,
          income,
          investment,
          emergencyReserveInvestment,
          fixedCosts,
          savingsRate: income > 0 ? (investment / income) * 100 : null,
          remainingBalance
        };
      });

    // Deduplicar por key (ano-mês) para evitar duplicatas do Firestore
    const seen = new Map<string, InvestmentMonthSummary>();
    for (const s of summaries) {
      const existing = seen.get(s.key);
      if (!existing || (!existing.income && !existing.investment && (s.income || s.investment))) {
        seen.set(s.key, s);
      }
    }
    return [...seen.values()].filter((s) => s.income || s.investment);
  }

  private buildAvailableYears(monthSummaries: InvestmentMonthSummary[]): number[] {
    const years = new Set<number>(monthSummaries.map((summary) => summary.year));
    years.add(this.currentYear);
    return [...years].sort((a, b) => b - a);
  }

  private getSummariesForYear(year: number): InvestmentMonthSummary[] {
    const seen = new Map<string, InvestmentMonthSummary>();
    for (const s of this.allMonthSummaries) {
      if (s.year === year && !seen.has(s.key)) seen.set(s.key, s);
    }
    return [...seen.values()].sort((a, b) => b.monthNumber - a.monthNumber);
  }

  private buildCurrentMonthFallback(year: number, monthNumber: number): InvestmentMonthSummary {
    const label = `${this.monthNames[monthNumber - 1]} ${year}`;

    return {
      key: `${year}-${String(monthNumber).padStart(2, '0')}`,
      label,
      year,
      monthNumber,
      income: 0,
      investment: 0,
      emergencyReserveInvestment: 0,
      fixedCosts: 0,
      savingsRate: null,
      remainingBalance: 0
    };
  }

  private sumEmergencyReserveInvestments(events: FinancialEvent[]): number {
    return (events ?? [])
      .filter((event) => event.type === 'investment' && this.isDepositedInvestment(event) && this.isEmergencyReserveEvent(event))
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);
  }

  private sumEmergencyReserveNetInvestments(events: FinancialEvent[], investmentEventById: Map<string, FinancialEvent>): number {
    const gross = this.sumEmergencyReserveInvestments(events);
    const withdrawals = (events ?? [])
      .filter((event) => this.isInvestmentWithdrawal(event))
      .reduce((sum, event) => {
        const sourceEvent = event.investmentSourceEventId ? investmentEventById.get(event.investmentSourceEventId) : undefined;
        if (!sourceEvent || !this.isEmergencyReserveEvent(sourceEvent)) {
          return sum;
        }

        return sum + this.safeNumber(event.amount);
      }, 0);

    return Number((gross - withdrawals).toFixed(2));
  }

  private isEmergencyReserveEvent(event: FinancialEvent): boolean {
    const tags = event.tags ?? [];
    if (!tags.length || !this.emergencyReserveGoalTagKeys.size) {
      return false;
    }

    return tags.some((tag) => this.emergencyReserveGoalTagKeys.has(normalizeTagName(tag)));
  }

  private resolveEmergencyReserveGoalTagKeys(budgets: Budget[]): Set<string> {
    const keys = new Set<string>(this.defaultEmergencyGoalTagKeys);

    for (const budget of budgets) {
      if (budget.active === false) {
        continue;
      }

      const goalName = normalizeTagName(budget.targetName || budget.targetId);
      if (goalName !== this.emergencyGoalName) {
        continue;
      }

      if (budget.targetName) {
        keys.add(normalizeTagName(budget.targetName));
      }
      if (budget.targetId) {
        keys.add(normalizeTagName(budget.targetId));
      }
    }

    return keys;
  }

  private computeFixedCosts(month: MonthDefinition): number {
    const hasDailyEvents = (month.events ?? []).some((event) => event.type === 'daily');
    const dailyFromEvents = (month.events ?? [])
      .filter((event) => event.type === 'daily')
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);

    const fixedRecurringExpenses = (month.events ?? [])
      .filter((event) => event.type === 'expense' && event.recurrenceKind === 'fixed' && event.benefit !== true)
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);

    const legacyDaily = !hasDailyEvents ? this.safeNumber(month.dailyFixedCost) : 0;
    return dailyFromEvents + fixedRecurringExpenses + legacyDaily;
  }

  private enrichMonthsWithSeries(months: MonthDefinition[]): MonthDefinition[] {
    return (months ?? []).map((month) => ({
      ...month,
      events: this.dedupEvents(this.getMonthEvents(month))
    }));
  }

  private dedupEvents(events: FinancialEvent[]): FinancialEvent[] {
    const seen = new Set<string>();
    const result: FinancialEvent[] = [];
    for (const event of events ?? []) {
      const key = `${event.type}|${event.day}|${Number(event.amount).toFixed(2)}|${(event.label ?? '').trim().toLowerCase()}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      result.push(event);
    }
    return result;
  }

  getMonthEvents(month: MonthDefinition): FinancialEvent[] {
    const events = [...(month.events ?? [])];
    const mY = month.year;
    const mM = month.monthNumber;
    if (!mY || !mM) {
      return events;
    }

    const monthKey = month.key;
    const daysInMonth = new Date(mY, mM, 0).getDate();
    const existingSeriesIds = new Set(
      (month.events ?? []).filter((e) => e.seriesId).map((e) => e.seriesId)
    );

    for (const series of this.seriesDefinitions) {
      if (!series.isActive) {
        continue;
      }
      if (series.type === 'daily') {
        continue;
      }

      const parsed = this.parseMonthKey(series.createdInMonthKey);
      if (!parsed) {
        continue;
      }

      if (parsed.year > mY || (parsed.year === mY && parsed.month > mM)) {
        continue;
      }

      if (series.endedInMonthKey) {
        const ended = this.parseMonthKey(series.endedInMonthKey);
        if (ended && (mY > ended.year || (mY === ended.year && mM > ended.month))) {
          continue;
        }
      }

      if (series.recurrenceKind === 'installment' && series.seriesOccurrences != null && series.seriesOccurrences > 0) {
        const offset = (mY - parsed.year) * 12 + (mM - parsed.month);
        if (offset >= series.seriesOccurrences) {
          continue;
        }
      }

      if (existingSeriesIds.has(series.id)) {
        continue;
      }

      const override = (month.seriesOverrides ?? [])
        .filter((o) => o.seriesId === series.id)
        .reduce<SeriesOccurrenceOverride | undefined>(
          (merged, current) => (merged ? { ...merged, ...current } : { ...current }),
          undefined
        );
      if (override?.action === 'skip') {
        continue;
      }

      const day = Math.min(override?.day ?? series.day, daysInMonth);
      const amount = override?.amount ?? series.amount;
      const label = override?.label ?? series.label;

            // Evita duplicar um lançamento real que já represente essa ocorrência
      // (ex.: séries antigas sem seriesId no evento).
      const alreadyPresent = events.some(
        (e) =>
          e.type === series.type &&
          e.day === day &&
          Number(e.amount) === Number(amount)
      );
      if (alreadyPresent) {
        continue;
      }

      const virtualEvent: FinancialEvent = {
        id: `v:${series.id}:${monthKey}:${day}`,
        seriesId: series.id,
        recurrenceKind: series.recurrenceKind,
        repeatMode: series.repeatMode,
        seriesOccurrences: series.seriesOccurrences,
        day,
        label,
        amount,
        type: series.type,
        tags: series.tags,
        paid: override?.paid,
        paidAt: override?.paidAt
      };

      events.push(virtualEvent);
    }

    return events;
  }

    private parseMonthKey(key: string): { year: number; month: number } | null {
    if (!key) {
      return null;
    }
    const parts = key.split('-');
    if (parts.length !== 2) {
      return null;
    }

    const a = parseInt(parts[0], 10);
    const b = parseInt(parts[1], 10);

    if (!Number.isNaN(a) && !Number.isNaN(b)) {
      if (a > 12) {
        return { year: a, month: b };
      }
      return { year: b, month: a };
    }

    const MONTH_MAP: Record<string, number> = {
      jan: 1, fev: 2, mar: 3, abr: 4, mai: 5, jun: 6,
      jul: 7, ago: 8, set: 9, out: 10, nov: 11, dez: 12
    };
    const month = MONTH_MAP[parts[0]?.toLowerCase()];
    const year = parseInt(parts[1], 10);
    if (month && !Number.isNaN(year)) {
      return { year, month };
    }

    return null;
  }

  private sumEvents(events: FinancialEvent[], type: FinancialEvent['type']): number {
    return events
      .filter((event) => event.type === type && event.suppressed !== true && event.benefit !== true)
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);
  }

  private sumIncomeExcludingWithdrawals(events: FinancialEvent[]): number {
    return (events ?? [])
      .filter((event) => event.type === 'income' && !this.isInvestmentWithdrawal(event) && event.suppressed !== true && event.benefit !== true)
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);
  }

  private sumNetInvestments(events: FinancialEvent[], _investmentEventById: Map<string, FinancialEvent>): number {
    const gross = (events ?? [])
      .filter((event) => event.type === 'investment' && event.suppressed !== true && this.isDepositedInvestment(event) && event.benefit !== true)
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);

    const withdrawals = (events ?? [])
      .filter((event) => this.isInvestmentWithdrawal(event))
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);

    return Number((gross - withdrawals).toFixed(2));
  }

  private isInvestmentWithdrawal(event: FinancialEvent): boolean {
    return event.type === 'income' && !!event.investmentSourceEventId && event.suppressed !== true;
  }

  /**
   * Aportes legados (sem `paid`) contam como depositados. Só `paid === false`
   * significa "ainda planejado", e nesse caso não entra em nenhum total.
   */
  private isDepositedInvestment(event: FinancialEvent): boolean {
    return event.paid !== false;
  }

  private buildInvestmentSources(months: MonthDefinition[]): InvestmentSource[] {
    const withdrawnMap = this.buildInvestmentWithdrawnMap(months);
    const sources: InvestmentSource[] = [];

    for (const month of months) {
      for (const event of month.events ?? []) {
        if (event.type !== 'investment' || !event.id || event.suppressed === true || !this.isDepositedInvestment(event)) {
          continue;
        }

        const amount = this.safeNumber(event.amount);
        const withdrawn = Number((withdrawnMap.get(event.id) ?? 0).toFixed(2));
        const available = Number(Math.max(0, amount - withdrawn).toFixed(2));

        sources.push({
          id: event.id,
          monthKey: month.key,
          monthLabel: `${month.title} ${month.year}`,
          year: month.year,
          monthNumber: month.monthNumber,
          day: event.day,
          label: event.label,
          amount,
          withdrawn,
          available,
          tags: event.tags
        });
      }
    }

    return sources.sort((a, b) => {
      const aAvailable = a.available > 0 ? 1 : 0;
      const bAvailable = b.available > 0 ? 1 : 0;
      if (aAvailable !== bAvailable) {
        return bAvailable - aAvailable;
      }
      if (a.year !== b.year) {
        return b.year - a.year;
      }
      if (a.monthNumber !== b.monthNumber) {
        return b.monthNumber - a.monthNumber;
      }
      return b.day - a.day;
    });
  }

  private buildInvestmentWithdrawnMap(months: MonthDefinition[]): Map<string, number> {
    const totals = new Map<string, number>();

    for (const month of months) {
      for (const event of month.events ?? []) {
        if (event.type !== 'income' || !event.investmentSourceEventId || event.suppressed === true) {
          continue;
        }

        const previous = totals.get(event.investmentSourceEventId) ?? 0;
        totals.set(event.investmentSourceEventId, Number((previous + this.safeNumber(event.amount)).toFixed(2)));
      }
    }

    return totals;
  }

  private buildWithdrawalGoals(budgets: Budget[], sources: InvestmentSource[]): InvestmentWithdrawalGoal[] {
    const goals: InvestmentWithdrawalGoal[] = [];
    const matchedSourceIds = new Set<string>();
    const seenTagKeys = new Set<string>();

    for (const budget of budgets) {
      if (budget.scope !== 'investment' || budget.active === false) {
        continue;
      }

      const tagKey = normalizeTagName(budget.targetId || budget.targetName);
      if (!tagKey || seenTagKeys.has(tagKey)) {
        continue;
      }
      seenTagKeys.add(tagKey);

      const matching = sources.filter((source) =>
        (source.tags ?? []).some((tag) => normalizeTagName(tag) === tagKey)
      );
      if (!matching.length) {
        continue;
      }

      matching.forEach((source) => matchedSourceIds.add(source.id));
      goals.push(this.createWithdrawalGoal(budget.id, budget.targetName || budget.targetId, tagKey, matching));
    }

    const unmatched = sources.filter((source) => !matchedSourceIds.has(source.id) && source.available > 0);
    if (unmatched.length) {
      goals.push(this.createWithdrawalGoal('__no_goal__', 'Sem objetivo', '', unmatched));
    }

    return goals.sort((a, b) => {
      const aAvailable = a.available > 0 ? 1 : 0;
      const bAvailable = b.available > 0 ? 1 : 0;
      if (aAvailable !== bAvailable) {
        return bAvailable - aAvailable;
      }
      return b.available - a.available;
    });
  }

  private createWithdrawalGoal(
    id: string,
    name: string,
    tagKey: string,
    sources: InvestmentSource[]
  ): InvestmentWithdrawalGoal {
    const invested = Number(sources.reduce((sum, source) => sum + source.amount, 0).toFixed(2));
    const withdrawn = Number(sources.reduce((sum, source) => sum + source.withdrawn, 0).toFixed(2));
    return {
      id,
      name,
      tagKey,
      invested,
      withdrawn,
      available: Number(Math.max(0, invested - withdrawn).toFixed(2)),
      sources
    };
  }

  private allocateWithdrawal(
    goal: InvestmentWithdrawalGoal,
    amount: number
  ): Array<{ source: InvestmentSource; amount: number }> {
    const sorted = [...goal.sources]
      .filter((source) => source.available > 0)
      .sort((a, b) => {
        if (b.available !== a.available) {
          return b.available - a.available;
        }
        if (a.year !== b.year) {
          return a.year - b.year;
        }
        if (a.monthNumber !== b.monthNumber) {
          return a.monthNumber - b.monthNumber;
        }
        return a.day - b.day;
      });

    const allocations: Array<{ source: InvestmentSource; amount: number }> = [];
    let remaining = Number(amount.toFixed(2));

    for (const source of sorted) {
      if (remaining <= 0) {
        break;
      }

      const take = Number(Math.min(source.available, remaining).toFixed(2));
      if (take <= 0) {
        continue;
      }

      allocations.push({ source, amount: take });
      remaining = Number((remaining - take).toFixed(2));
    }

    return allocations;
  }

  private createWithdrawalEvent(
    source: InvestmentSource,
    goal: InvestmentWithdrawalGoal,
    amount: number,
    date: Date
  ): FinancialEvent {
    const tags = source.tags && source.tags.length > 0
      ? source.tags
      : (goal.tagKey ? [goal.name] : undefined);

    return {
      id: this.generateEventId(),
      day: date.getDate(),
      label: `Resgate de ${goal.name}`,
      amount,
      type: 'income',
      tags,
      investmentSourceEventId: source.id,
      investmentMovement: 'withdrawal'
    };
  }

  private ensureMonthForDate(date: Date): MonthDefinition | null {
    const year = date.getFullYear();
    const monthNumber = date.getMonth() + 1;
    const existing = this.monthDefinitions.find(
      (month) => month.year === year && month.monthNumber === monthNumber
    );
    if (existing) {
      return existing;
    }

    const key = `${year}-${String(monthNumber).padStart(2, '0')}`;
    const created: MonthDefinition = {
      id: key,
      key,
      title: this.monthNames[monthNumber - 1],
      year,
      monthNumber,
      openingBalance: 0,
      dailyFixedCost: 0,
      events: []
    };

    this.monthDefinitions = [...this.monthDefinitions, created].sort(
      (a, b) => a.year - b.year || a.monthNumber - b.monthNumber
    );

    return created;
  }

  private buildContributionMonths(
    startDate: Date,
    recurrenceKind: RecurrenceKind,
    installments: number
  ): MonthDefinition[] {
    if (recurrenceKind === 'single') {
      const month = this.ensureMonthForDate(startDate);
      return month ? [month] : [];
    }

    if (recurrenceKind === 'installment') {
      const count = Math.max(1, installments);
      const months: MonthDefinition[] = [];
      for (let i = 0; i < count; i += 1) {
        const cursor = new Date(startDate);
        cursor.setMonth(cursor.getMonth() + i);
        const month = this.ensureMonthForDate(cursor);
        if (month) {
          months.push(month);
        }
      }
      return months;
    }

    // Fixo: cria eventos do mês inicial até o último mês carregado.
    const months: MonthDefinition[] = [];
    const last = this.monthDefinitions.length
      ? this.monthDefinitions[this.monthDefinitions.length - 1]
      : null;
    if (!last) {
      const month = this.ensureMonthForDate(startDate);
      return month ? [month] : [];
    }

    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
    while (
      cursor.getFullYear() < last.year ||
      (cursor.getFullYear() === last.year && cursor.getMonth() + 1 <= last.monthNumber)
    ) {
      const month = this.ensureMonthForDate(cursor);
      if (month) {
        months.push(month);
      }
      cursor.setMonth(cursor.getMonth() + 1);
    }

    return months;
  }

  private generateEventId(): string {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
      return crypto.randomUUID();
    }

    return `evt-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  private maskCurrencyFromDigits(rawValue: string): { display: string; amount: number | null } {
    const digits = (rawValue ?? '').replace(/\D/g, '');
    if (!digits) {
      return { display: '', amount: null };
    }

    const amount = Number((Number(digits) / 100).toFixed(2));
    return {
      display: amount.toLocaleString('pt-BR', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      }),
      amount
    };
  }

  private getTodayInputDate(): string {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  }

  private formatDateLabel(date: Date): string {
    return date.toLocaleDateString('pt-BR');
  }

  private safeNumber(value: number): number {
    return Number.isFinite(value) ? value : 0;
  }
}
