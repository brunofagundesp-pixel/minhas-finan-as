import { Injectable, NgZone, OnDestroy } from '@angular/core';
import { Observable } from 'rxjs';

import { FinanceApiService, FinancialEvent, MonthDefinition } from './finance-api.service';

/**
 * Service responsável por "fechar" automaticamente o dia anterior. Regra:
 *
 *   Se o dia que acabou de passar não recebeu NENHUM lançamento manual de
 *   diário (diária avulsa, override ou skip), assume-se que o usuário não
 *   gastou nada — e marcamos o placeholder da série diária fixa daquele dia
 *   com `dailyOccurrenceAction: 'skip'`, zerando o custo do dia.
 *
 * Observações:
 * - O relógio só roda enquanto o app está aberto (não há cron/back-end). Por
 *   isso, ao abrir o app, `catchUpOntem` processa o dia anterior para cobrir
 *   viradas que aconteceram com o app fechado.
 * - Idempotente: dias com movimentação manual ou já pulados não são alterados.
 */
@Injectable({ providedIn: 'root' })
export class DailyAutoSkipService implements OnDestroy {
  private timerHandle?: ReturnType<typeof setInterval>;
  private lastSeenDateKey?: string;
  private catchUpDoneKey?: string;
  private getMonths?: () => MonthDefinition[];

  /** Intervalo de checagem em ms (default: 60s). */
  private readonly tickIntervalMs = 60_000;

  constructor(
    private readonly financeApi: FinanceApiService,
    private readonly zone: NgZone
  ) {}

  /**
   * Inicia o relógio. Recebe um getter para os meses correntes (assim a
   * service não precisa duplicar a fonte de verdade).
   */
  start(getMonths: () => MonthDefinition[]): void {
    this.stop();
    this.getMonths = getMonths;
    this.lastSeenDateKey = this.todayKey();

    // Roda fora do Angular zone para não disparar change detection a cada
    // minuto sem necessidade.
    this.zone.runOutsideAngular(() => {
      this.timerHandle = setInterval(() => this.tick(), this.tickIntervalMs);
    });
  }

  stop(): void {
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = undefined;
    }
  }

  ngOnDestroy(): void {
    this.stop();
  }

  /**
   * Processa "ontem" quando o app abre, cobrindo o caso em que a virada de
   * meia-noite aconteceu com o app fechado. Idempotente: só roda uma vez por
   * dia por sessão e não mexe se já houve movimentação/skip.
   */
  catchUpOntem(): void {
    const yesterday = this.previousLocalDay();
    const key = this.dateKey(yesterday.year, yesterday.month, yesterday.day);
    if (this.catchUpDoneKey === key) return;

    const months = this.getMonths?.() ?? [];
    if (months.length === 0) return;

    this.catchUpDoneKey = key;

    const update = this.buildAutoSkipForDay(yesterday, months);
    if (!update) return;

    this.financeApi.updateMonth(update).subscribe({
      error: (err) => console.warn('[daily-auto-skip] falhou ao salvar catch-up', err)
    });
  }

  // --- internals ---

  private tick(): void {
    const nowKey = this.todayKey();
    if (nowKey === this.lastSeenDateKey) return;

    // Cruzou a meia-noite: processa o dia que acabou de passar.
    const yesterday = this.previousLocalDay();
    this.lastSeenDateKey = nowKey;

    const months = this.getMonths?.() ?? [];
    if (months.length === 0) return;

    const update = this.buildAutoSkipForDay(yesterday, months);
    if (!update) return;

    // Volta pro Angular zone para que a UI reaja ao update.
    this.zone.run(() => {
      this.financeApi.updateMonth(update).subscribe({
        error: (err) => console.warn('[daily-auto-skip] falhou ao salvar', err)
      });
    });
  }

  /**
   * Calcula a versão atualizada do `MonthDefinition` para o dia `target`.
   *
   * A série diária fixa é materializada como um evento `daily` (placeholder)
   * para cada dia. Se o dia tem uma movimentação manual (diária avulsa,
   * override ou skip), nada é feito. Caso contrário, os placeholders daquele
   * dia são marcados como `skip` para que o valor fixo não conte.
   *
   * Retorna `null` quando nada precisa mudar.
   */
  buildAutoSkipForDay(
    target: { year: number; month: number; day: number },
    months: MonthDefinition[]
  ): MonthDefinition | null {
    const month = months.find(
      (m) => m.year === target.year && m.monthNumber === target.month
    );
    if (!month) return null;

    const dayEvents = month.events.filter(
      (e) => e.type === 'daily' && e.day === target.day
    );

    // Movimentação manual no dia: diária avulsa (single/sem série) ou um
    // override/skip já registrado. Nesse caso o usuário define o valor.
    const hasManualActivity = dayEvents.some(
      (e) =>
        (e.recurrenceKind ?? 'single') === 'single' ||
        !e.seriesId ||
        !!e.dailyOccurrenceAction
    );
    if (hasManualActivity) return null;

    // Placeholders de séries diárias fixas sem interação.
    const hasPlaceholder = dayEvents.some(
      (e) => e.seriesId && !e.dailyOccurrenceAction
    );
    if (!hasPlaceholder) return null;

    let changed = false;
    const newEvents: FinancialEvent[] = month.events.map((e) => {
      if (e.type === 'daily' && e.day === target.day && e.seriesId && !e.dailyOccurrenceAction) {
        changed = true;
        return { ...e, amount: 0, suppressed: true, dailyOccurrenceAction: 'skip' };
      }
      return e;
    });

    return changed ? { ...month, events: newEvents } : null;
  }

  // --- helpers ---

  /** Chave do dia local no formato YYYY-MM-DD. */
  private todayKey(): string {
    const now = new Date();
    return this.dateKey(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  private dateKey(year: number, month: number, day: number): string {
    const m = String(month).padStart(2, '0');
    const d = String(day).padStart(2, '0');
    return `${year}-${m}-${d}`;
  }

  private previousLocalDay(): { year: number; month: number; day: number } {
    const now = new Date();
    now.setDate(now.getDate() - 1);
    return {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate()
    };
  }
}
