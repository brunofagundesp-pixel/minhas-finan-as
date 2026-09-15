import { Component, OnDestroy, OnInit } from '@angular/core';
import { Subscription, combineLatest } from 'rxjs';

import { Budget } from '../../../core/models/budget.model';
import { normalizeTagName } from '../../../core/models/tag.model';
import { BudgetCalculatorService, BudgetProgress } from '../../../core/services/budget-calculator.service';
import { BudgetsService } from '../../../core/services/budgets.service';
import { FinanceApiService, FinancialEvent, MonthDefinition } from '../../../core/services/finance-api.service';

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
  private allInvestmentSources: InvestmentSource[] = [];
  private allWithdrawalGoals: InvestmentWithdrawalGoal[] = [];
  selectedYear = this.currentYear;
  availableYears: number[] = [];

  isWithdrawalModalOpen = false;
  selectedWithdrawalGoalId = '';
  withdrawalAmountInput = '';
  withdrawalAmount: number | null = null;
  withdrawalDate = '';
  withdrawalError = '';
  withdrawalFeedback = '';
  isSavingWithdrawal = false;

  constructor(
    private readonly financeApi: FinanceApiService,
    private readonly budgetsService: BudgetsService,
    private readonly calculator: BudgetCalculatorService
  ) {}

  ngOnInit(): void {
    this.subscription.add(
      combineLatest([
        this.financeApi.getMonths(),
        this.budgetsService.budgets$,
        this.financeApi.getCards(),
        this.financeApi.getCardLaunches()
      ]).subscribe({
        next: ([months, budgets, cards, cardLaunches]) => {
          const investmentBudgets = (budgets ?? []).filter((budget) => budget.scope === 'investment');
          this.emergencyReserveGoalTagKeys = this.resolveEmergencyReserveGoalTagKeys(investmentBudgets as Budget[]);
          this.monthDefinitions = months ?? [];
          this.allInvestmentSources = this.buildInvestmentSources(this.monthDefinitions);
          this.allWithdrawalGoals = this.buildWithdrawalGoals(investmentBudgets as Budget[], this.allInvestmentSources);
          this.allMonthSummaries = this.buildMonthSummaries(months ?? []);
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

  get currentMonthIncome(): number {
    return this.currentMonthSummary.income;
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

  get withdrawalGoals(): InvestmentWithdrawalGoal[] {
    return this.allWithdrawalGoals;
  }

  get hasWithdrawableInvestments(): boolean {
    return this.allWithdrawalGoals.some((goal) => goal.available > 0);
  }

  get selectedWithdrawalGoal(): InvestmentWithdrawalGoal | undefined {
    return this.allWithdrawalGoals.find((goal) => goal.id === this.selectedWithdrawalGoalId);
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
      .filter((event) => event.type === 'expense' && event.recurrenceKind === 'fixed')
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);

    const legacyDaily = !hasDailyEvents ? this.safeNumber(month.dailyFixedCost) : 0;
    return dailyFromEvents + fixedRecurringExpenses + legacyDaily;
  }

  private sumEvents(events: FinancialEvent[], type: FinancialEvent['type']): number {
    return events
      .filter((event) => event.type === type && event.suppressed !== true)
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);
  }

  private sumIncomeExcludingWithdrawals(events: FinancialEvent[]): number {
    return (events ?? [])
      .filter((event) => event.type === 'income' && !this.isInvestmentWithdrawal(event) && event.suppressed !== true)
      .reduce((sum, event) => sum + this.safeNumber(event.amount), 0);
  }

  private sumNetInvestments(events: FinancialEvent[], _investmentEventById: Map<string, FinancialEvent>): number {
    const gross = (events ?? [])
      .filter((event) => event.type === 'investment' && event.suppressed !== true && this.isDepositedInvestment(event))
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
