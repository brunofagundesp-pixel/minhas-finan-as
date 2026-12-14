import { Injectable } from '@angular/core';
import { AngularFirestore } from '@angular/fire/compat/firestore';
import { AngularFireAuth } from '@angular/fire/compat/auth';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import { map, Observable, of, switchMap } from 'rxjs';

export interface CreditCard {
  id?: number | string;
  name: string;
  brand: string;
  limit: number;
  dueDay: number;
  firstDueDate: string;
  closeDaysBefore: number;
  closeDay?: number;
  dueMonthOffset?: number;
  parentCardName: string;
  avatarColor: string;
}

export type LaunchRepeatMode = 'single' | 'installment' | 'fixed';

export interface CardLaunch {
  id?: number | string;
  externalSourceId?: string;
  externalSeriesKey?: string;
  cardId: number | string;
  amount: number;
  date: string;
  invoiceMonthRef?: string;
  repeatMode: LaunchRepeatMode;
  seriesId?: string;
  installmentNumber?: number;
  installmentTotal?: number;
  paid?: boolean;
  paidAt?: string;
  account: string;
  description: string;
  notes: string;
  tags: string;
}

export interface PluggyImportedTransactionRef {
  accountId: string;
  transactionId: string;
}

export type EventType = 'income' | 'expense' | 'investment' | 'daily';
export type RepeatMode = 'daily' | 'weekly' | 'monthly';
export type RecurrenceKind = 'single' | 'installment' | 'fixed';

export interface FinancialEvent {
  id?: string;
  seriesId?: string;
  recurrenceKind?: RecurrenceKind;
  repeatMode?: RepeatMode;
  seriesOccurrences?: number | null;
  suppressed?: boolean;
  dailyOccurrenceAction?: 'skip' | 'override';
  paid?: boolean;
  paidAt?: string;
  day: number;
  label: string;
  amount: number;
  type: EventType;
  tags?: string[];
  investmentSourceEventId?: string;
  investmentMovement?: 'withdrawal';
  externalSourceId?: string;
  /**
   * Quando true, o lançamento é de benefício (ex.: vale-alimentação): é
   * rastreado separadamente e NÃO afeta o saldo do caixa.
   */
  benefit?: boolean;
}

export interface SeriesDefinition {
  id: string;
  label: string;
  amount: number;
  type: EventType;
  day: number;
  repeatMode: RepeatMode;
  recurrenceKind: RecurrenceKind;
  seriesOccurrences?: number | null;
  tags?: string[];
  benefit?: boolean;
  isActive: boolean;
  createdInMonthKey: string;
  endedInMonthKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SeriesOccurrenceOverride {
  seriesId: string;
  day: number;
  action?: 'skip';
  paid?: boolean;
  paidAt?: string;
  amount?: number;
  label?: string;
}

export interface MonthDefinition {
  id: string;
  key: string;
  title: string;
  year: number;
  monthNumber: number;
  openingBalance: number;
  dailyFixedCost: number;
  events: FinancialEvent[];
  seriesOverrides?: SeriesOccurrenceOverride[];
}

export type PluggyCardMappings = Record<string, string>;

/**
 * Janela opcional para limitar a leitura de `users/{uid}/months`. Útil para
 * acelerar o boot evitando trazer anos antigos. Quando omitido, retorna todos
 * os meses do usuário.
 */
export interface MonthsQueryRange {
  /** Inclusive — só traz meses com `year >= fromYear`. */
  fromYear?: number;
  /** Inclusive — só traz meses com `year <= toYear`. */
  toYear?: number;
}

@Injectable({ providedIn: 'root' })
export class FinanceApiService {
  private readonly monthsCollection = 'months';
  private readonly seriesCollection = 'series';
  private readonly cardsCollection = 'cards';
  private readonly cardLaunchesCollection = 'cardLaunches';
  private readonly settingsCollection = 'settings';

  constructor(
    private readonly firestore: AngularFirestore,
    private readonly afAuth: AngularFireAuth
  ) {}

  private async uid(): Promise<string> {
    const user = await this.afAuth.currentUser;
    if (!user) throw new Error('Usuário não autenticado');
    return user.uid;
  }

  getMonths(range?: MonthsQueryRange): Observable<MonthDefinition[]> {
    return this.afAuth.authState.pipe(
      switchMap(user => {
        if (!user) return of([]);
        return this.firestore
          .collection<MonthDefinition>(
            `users/${user.uid}/${this.monthsCollection}`,
            (ref) => {
              let query: firebase.firestore.Query = ref;
              if (range?.fromYear !== undefined) {
                query = query.where('year', '>=', range.fromYear);
              }
              if (range?.toYear !== undefined) {
                query = query.where('year', '<=', range.toYear);
              }
              return query;
            }
          )
          .valueChanges({ idField: 'id' });
      }),
      map(months => this.consolidateMonths(months).sort((a, b) => (a.year - b.year) || (a.monthNumber - b.monthNumber)))
    );
  }

  /**
   * Consolida meses duplicados (mesmo ano/mês com documentos distintos) em um
   * único registro, mesclando os eventos por `id`. Evita que lançamentos
   * (ex.: resgates de investimento) fiquem "órfãos" num documento que o ledger
   * descarta. Mantém o documento com mais eventos como base (mesma regra do
   * ledger em `app.component.ts`).
   */
  private consolidateMonths(months: MonthDefinition[]): MonthDefinition[] {
    const byKey = new Map<string, MonthDefinition>();
    const order: string[] = [];

    for (const month of months) {
      const key = `${month.year}-${String(month.monthNumber).padStart(2, '0')}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, month);
        order.push(key);
        continue;
      }

      const existingCount = existing.events?.length ?? 0;
      const monthCount = month.events?.length ?? 0;
      const base = existingCount >= monthCount ? existing : month;
      const other = base === existing ? month : existing;

      const seen = new Set<string>();
      const merged: FinancialEvent[] = [];
      for (const event of [...(base.events ?? []), ...(other.events ?? [])]) {
        const eventKey = event.id ?? JSON.stringify(event);
        if (seen.has(eventKey)) {
          continue;
        }
        seen.add(eventKey);
        merged.push(event);
      }

      byKey.set(key, { ...base, events: merged });
    }

    return order.map((key) => byKey.get(key) as MonthDefinition);
  }

  updateMonth(month: MonthDefinition): Observable<MonthDefinition> {
    const payload = JSON.parse(JSON.stringify(month));
    return new Observable<MonthDefinition>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection(`users/${uid}/${this.monthsCollection}`).doc(String(month.id)).set(payload)
      ).then(() => {
        observer.next(month);
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }

  getPluggyCardMappings(): Observable<PluggyCardMappings> {
    return this.afAuth.authState.pipe(
      switchMap((user) => {
        if (!user) return of({});
        return this.firestore.doc<{ cardMappings?: PluggyCardMappings }>(
          `users/${user.uid}/${this.settingsCollection}/pluggy`
        ).valueChanges().pipe(map((settings) => settings?.cardMappings ?? {}));
      })
    );
  }

  getPluggyImportKeys(): Observable<string[]> {
    return this.afAuth.authState.pipe(
      switchMap((user) => {
        if (!user) return of([]);
        return this.firestore.collection<{ accountId: string; transactionId: string }>(
          `users/${user.uid}/pluggyImports`
        ).valueChanges().pipe(map((items) => items.map((item) => `${item.accountId}:${item.transactionId}`)));
      })
    );
  }

  markPluggyTransactionsImported(transactions: PluggyImportedTransactionRef[]): Observable<void> {
    return new Observable<void>((observer) => {
      this.uid().then(async (uid) => {
        const unique = [...new Map(transactions.map((item) => [`${item.accountId}:${item.transactionId}`, item])).values()];
        const collection = this.firestore.collection(`users/${uid}/pluggyImports`);
        for (let offset = 0; offset < unique.length; offset += 400) {
          const batch = this.firestore.firestore.batch();
          for (const item of unique.slice(offset, offset + 400)) {
            const docId = `${item.accountId}__${item.transactionId}`.replace(/[^a-zA-Z0-9_-]/g, '_');
            batch.set(collection.doc(docId).ref, { ...item, importedAt: new Date().toISOString() }, { merge: true });
          }
          await batch.commit();
        }
      }).then(() => { observer.next(); observer.complete(); })
        .catch((error) => observer.error(error));
    });
  }

  savePluggyCardMappings(cardMappings: PluggyCardMappings): Observable<void> {
    return new Observable<void>((observer) => {
      this.uid().then((uid) => this.firestore.doc(`users/${uid}/${this.settingsCollection}/pluggy`)
        .set({ cardMappings, updatedAt: new Date().toISOString() }, { merge: true }))
        .then(() => { observer.next(); observer.complete(); })
        .catch((error) => observer.error(error));
    });
  }

  getCards(): Observable<CreditCard[]> {
    return this.afAuth.authState.pipe(
      switchMap(user => {
        if (!user) return of([]);
        return this.firestore
          .collection<CreditCard>(`users/${user.uid}/${this.cardsCollection}`)
          .valueChanges({ idField: 'id' });
      })
    );
  }

  createCard(card: CreditCard): Observable<CreditCard> {
    return new Observable<CreditCard>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection<CreditCard>(`users/${uid}/${this.cardsCollection}`).add(card)
      ).then((ref) => {
        observer.next({ ...card, id: ref.id });
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }

  updateCard(card: CreditCard): Observable<CreditCard> {
    const id = String(card.id);
    const payload = { ...card };
    delete payload.id;

    return new Observable<CreditCard>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection(`users/${uid}/${this.cardsCollection}`).doc(id).update(payload)
      ).then(() => {
        observer.next(card);
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }

  deleteCard(id: string | number): Observable<void> {
    return new Observable<void>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection(`users/${uid}/${this.cardsCollection}`).doc(String(id)).delete()
      ).then(() => {
        observer.next();
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }

  getCardLaunches(): Observable<CardLaunch[]> {
    return this.afAuth.authState.pipe(
      switchMap(user => {
        if (!user) return of([]);
        return this.firestore
          .collection<CardLaunch>(`users/${user.uid}/${this.cardLaunchesCollection}`)
          .valueChanges({ idField: 'id' });
      })
    );
  }

  createCardLaunch(launch: CardLaunch): Observable<CardLaunch> {
    return new Observable<CardLaunch>((observer) => {
      const payload = JSON.parse(JSON.stringify(launch));
      delete payload.id;
      this.uid().then(uid =>
        this.firestore.collection<CardLaunch>(`users/${uid}/${this.cardLaunchesCollection}`).add(payload)
      ).then((ref) => {
        observer.next({ ...launch, id: ref.id });
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }

  updateCardLaunch(launch: CardLaunch): Observable<CardLaunch> {
    const id = String(launch.id);
    const payload = JSON.parse(JSON.stringify(launch));
    delete payload.id;

    return new Observable<CardLaunch>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection(`users/${uid}/${this.cardLaunchesCollection}`).doc(id).update(payload)
      ).then(() => {
        observer.next(launch);
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }

  deleteCardLaunch(id: string | number): Observable<void> {
    return new Observable<void>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection(`users/${uid}/${this.cardLaunchesCollection}`).doc(String(id)).delete()
      ).then(() => {
        observer.next();
        observer.complete();
        })
        .catch((error) => observer.error(error));
    });
  }

  getSeries(): Observable<SeriesDefinition[]> {
    return this.afAuth.authState.pipe(
      switchMap(user => {
        if (!user) return of([]);
        return this.firestore
          .collection<SeriesDefinition>(`users/${user.uid}/${this.seriesCollection}`)
          .valueChanges({ idField: 'id' });
      })
    );
  }

  saveSeries(series: SeriesDefinition): Observable<SeriesDefinition> {
    const payload = JSON.parse(JSON.stringify(series));
    const docId = series.id;
    return new Observable<SeriesDefinition>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection(`users/${uid}/${this.seriesCollection}`).doc(docId).set(payload)
      ).then(() => {
        observer.next(series);
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }

  deleteSeries(seriesId: string): Observable<void> {
    return new Observable<void>((observer) => {
      this.uid().then(uid =>
        this.firestore.collection(`users/${uid}/${this.seriesCollection}`).doc(seriesId).delete()
      ).then(() => {
        observer.next();
        observer.complete();
      }).catch((error) => observer.error(error));
    });
  }
}
