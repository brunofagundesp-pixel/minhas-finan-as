/**
 * Reparador de meses duplicados no Firestore.
 *
 * O app passou por duas convenções de chave de mês ao longo do tempo:
 *   - antiga: "jan-2026", "fev-2026", ... (por extenso)
 *   - atual:  "2026-01", "2026-02", ... (numérica)
 *
 * Isso gerou documentos duplicados para o mesmo (year, monthNumber), com os
 * eventos espalhados entre eles. Como o ledger deduplica mantendo o documento
 * com MAIS eventos, e a aba de investimentos salva no PRIMEIRO documento que
 * encontra, lançamentos (ex.: resgates) podiam sumir do ledger.
 *
 * Este script consolida cada (year, monthNumber) em UM único documento de chave
 * numérica (ex.: "2026-11"), mesclando os eventos de todos os duplicados e
 * excluindo os documentos sobressalentes.
 *
 * Uso (Node 14+, usa a REST API do Firestore, sem firebase-admin):
 *   node repair-duplicate-months.mjs --all            # dry-run (só lista)
 *   node repair-duplicate-months.mjs --all --write    # aplica
 *   node repair-duplicate-months.mjs <UID> [--write]  # um usuário
 *
 * Credenciais: lê server/service-account.json (ou GOOGLE_APPLICATION_CREDENTIALS).
 */

import { readFileSync } from 'fs';
import { createSign } from 'crypto';
import { request } from 'https';

const SA_PATH = process.env.GOOGLE_APPLICATION_CREDENTIALS || 'server/service-account.json';
const TARGET = process.argv[2];
const WRITE = process.argv.includes('--write');

const MONTH_NAMES = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
];

if (!TARGET) {
  console.error('Use: node repair-duplicate-months.mjs <UID|--all> [--write]');
  process.exit(1);
}

const sa = JSON.parse(readFileSync(SA_PATH, 'utf8'));
const PROJECT = sa.project_id;

// ---------------------------------------------------------------------------
// JWT / token
// ---------------------------------------------------------------------------

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function makeJwt() {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: sa.token_uri,
    iat: now,
    exp: now + 3600
  };
  const input = b64url({ alg: 'RS256', typ: 'JWT' }) + '.' + b64url(claims);
  const signer = createSign('RSA-SHA256');
  signer.update(input);
  return input + '.' + signer.sign(sa.private_key, 'base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getToken() {
  const body = 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') +
    '&assertion=' + encodeURIComponent(makeJwt());
  const res = await httpRequest('POST', 'https://oauth2.googleapis.com/token', {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': Buffer.byteLength(body)
  }, body);
  if (res.status !== 200) {
    throw new Error('Falha ao obter token: ' + res.status + ' ' + res.body);
  }
  return JSON.parse(res.body).access_token;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function httpRequest(method, url, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method,
      headers
    }, (res) => {
      let out = '';
      res.on('data', (c) => (out += c));
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function firestoreBase() {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
}

async function apiGet(url, token) {
  return httpRequest('GET', url, { Authorization: 'Bearer ' + token });
}

async function apiPatch(url, token, payload) {
  const body = JSON.stringify(payload);
  return httpRequest('PATCH', url, {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  }, body);
}

async function apiDelete(url, token) {
  return httpRequest('DELETE', url, { Authorization: 'Bearer ' + token });
}

// ---------------------------------------------------------------------------
// Coleta de usuários
// ---------------------------------------------------------------------------

async function listUsers(token) {
  const users = [];
  let pageToken = null;
  do {
    let url = `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:batchGet?maxResults=1000`;
    if (pageToken) url += '&nextPageToken=' + encodeURIComponent(pageToken);
    const res = await apiGet(url, token);
    if (res.status !== 200) throw new Error('Falha ao listar usuários: ' + res.status + ' ' + res.body);
    const data = JSON.parse(res.body);
    for (const u of data.users || []) users.push(u);
    pageToken = data.nextPageToken || null;
  } while (pageToken);
  return users;
}

// ---------------------------------------------------------------------------
// Meses
// ---------------------------------------------------------------------------

async function listMonths(uid, token) {
  const docs = [];
  let pageToken = null;
  do {
    let url = `${firestoreBase()}/users/${uid}/months?pageSize=1000`;
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
    const res = await apiGet(url, token);
    if (res.status !== 200) throw new Error('Falha ao listar meses: ' + res.status);
    const data = JSON.parse(res.body);
    for (const doc of data.documents || []) docs.push(doc);
    pageToken = data.nextPageToken || null;
  } while (pageToken);
  return docs;
}

function fieldStr(f) {
  if (!f) return undefined;
  if (f.stringValue !== undefined) return f.stringValue;
  if (f.integerValue !== undefined) return Number(f.integerValue);
  if (f.doubleValue !== undefined) return Number(f.doubleValue);
  if (f.booleanValue !== undefined) return f.booleanValue;
  return undefined;
}

function rawEvents(doc) {
  const f = doc.fields || {};
  if (f.events && f.events.arrayValue && f.events.arrayValue.values) {
    return f.events.arrayValue.values;
  }
  return [];
}

function eventKey(ev) {
  const ef = ev && ev.mapValue && ev.mapValue.fields ? ev.mapValue.fields : {};
  const id = ef.id && ef.id.stringValue;
  return id || JSON.stringify(ev);
}

function mergeEvents(docs) {
  const seen = new Set();
  const merged = [];
  for (const doc of docs) {
    for (const ev of rawEvents(doc)) {
      const k = eventKey(ev);
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(ev);
      }
    }
  }
  return merged;
}

function canonicalId(year, monthNumber) {
  return `${year}-${String(monthNumber).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Reparo de um usuário
// ---------------------------------------------------------------------------

async function repairUser(uid, token, label) {
  const docs = await listMonths(uid, token);

  const byMonth = new Map();
  for (const doc of docs) {
    const f = doc.fields || {};
    const year = fieldStr(f.year);
    const monthNumber = fieldStr(f.monthNumber);
    if (!year || !monthNumber) continue;
    const key = `${year}-${String(monthNumber).padStart(2, '0')}`;
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key).push(doc);
  }

  const actions = [];
  for (const [key, group] of byMonth.entries()) {
    const [yearStr, monthStr] = key.split('-');
    const year = Number(yearStr);
    const monthNumber = Number(monthStr);
    const target = canonicalId(year, monthNumber);

    const needsMerge = group.length > 1;
    const docIds = group.map((d) => d.name.split('/').pop()).sort();

    // Um único documento: só renomeia se não estiver no formato canônico.
    const singleOff = group.length === 1 && docIds[0] !== target;

    if (!needsMerge && !singleOff) continue;

    const mergedEvents = needsMerge ? mergeEvents(group) : rawEvents(group[0]);

    // Base = documento com mais eventos (mesma regra do ledger).
    let base = group[0];
    for (const d of group) {
      if (rawEvents(d).length > rawEvents(base).length) base = d;
    }

    // seriesOverrides: preserva do base (e junta de outros, se houver).
    let seriesOverrides = null;
    const overrideParts = [];
    for (const d of group) {
      const f = d.fields || {};
      if (f.seriesOverrides && f.seriesOverrides.arrayValue && f.seriesOverrides.arrayValue.values) {
        overrideParts.push(...f.seriesOverrides.arrayValue.values);
      }
    }
    if (overrideParts.length) {
      seriesOverrides = { arrayValue: { values: overrideParts } };
    }

    const baseFields = JSON.parse(JSON.stringify(base.fields || {}));
    const fields = {
      ...baseFields,
      events: { arrayValue: { values: mergedEvents } },
      key: { stringValue: target },
      id: { stringValue: target },
      year: { integerValue: String(year) },
      monthNumber: { integerValue: String(monthNumber) },
      title: { stringValue: MONTH_NAMES[monthNumber - 1] || target }
    };
    if (seriesOverrides) fields.seriesOverrides = seriesOverrides;

    const toDelete = docIds.filter((id) => id !== target);

    actions.push({
      key,
      target,
      docIds,
      eventCount: mergedEvents.length,
      baseId: base.name.split('/').pop(),
      toDelete,
      fields
    });
  }

  return actions;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const token = await getToken();

  let targets;
  if (TARGET === '--all') {
    targets = (await listUsers(token)).map((u) => ({ uid: u.localId, label: u.email || u.localId }));
  } else if (TARGET.includes('@')) {
    const users = await listUsers(token);
    const found = users.find((u) => u.email === TARGET);
    if (!found) {
      console.error('Usuário não encontrado para o e-mail ' + TARGET);
      process.exit(1);
    }
    targets = [{ uid: found.localId, label: found.email }];
  } else {
    targets = [{ uid: TARGET, label: TARGET }];
  }

  let totalMerges = 0;
  let totalWrites = 0;
  let totalDeletes = 0;

  for (const t of targets) {
    let actions;
    try {
      actions = await repairUser(t.uid, token, t.label);
    } catch (e) {
      console.error(`ERRO ${t.label}: ${e.message}`);
      continue;
    }

    if (!actions.length) {
      console.log(`${t.label}: nenhum mês duplicado.`);
      continue;
    }

    console.log(`\n${t.label}:`);
    for (const a of actions) {
      const summary = `${a.key}: ${a.docIds.length} docs -> "${a.target}" (${a.eventCount} eventos; base=${a.baseId}; remover=${a.toDelete.join(',') || '-'})`;
      if (!WRITE) {
        console.log(`  [dry-run] ${summary}`);
        totalMerges += 1;
        continue;
      }

      const patchUrl = `${firestoreBase()}/users/${t.uid}/months/${a.target}`;
      const patchRes = await apiPatch(patchUrl, token, { fields: a.fields });
      if (patchRes.status !== 200) {
        console.error(`  ERRO ao gravar ${a.target}: ${patchRes.status} ${patchRes.body}`);
        continue;
      }
      totalWrites += 1;

      for (const id of a.toDelete) {
        const delRes = await apiDelete(`${firestoreBase()}/users/${t.uid}/months/${id}`, token);
        if (delRes.status === 200) {
          totalDeletes += 1;
          console.log(`  ok ${a.key}: gravou "${a.target}" e excluiu "${id}"`);
        } else {
          console.error(`  ERRO ao excluir ${id}: ${delRes.status} ${delRes.body}`);
        }
      }
    }
  }

  console.log('\nConcluído.');
  if (!WRITE) {
    console.log(`Dry-run: ${totalMerges} mês(es) a consolidar. Rode com --write para aplicar.`);
  } else {
    console.log(`Aplicado: ${totalWrites} gravação(ões), ${totalDeletes} exclusão(ões).`);
  }
}

main().catch((e) => {
  console.error('ERRO', e && e.message);
  process.exit(1);
});
