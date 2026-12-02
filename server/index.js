const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');
// firebase-functions only exists where the Cloud Function runs. This same file
// also serves as a plain Node app (Hostinger), so the dependency is optional.
let onRequest = null;
let defineSecret = null;
try {
  ({ onRequest } = require('firebase-functions/v2/https'));
  ({ defineSecret } = require('firebase-functions/params'));
} catch (error) {
  // Plain Node runtime: app.listen() at the bottom keeps serving requests.
}

const app = express();
app.use(cors());
app.use(express.json());

// ── Firebase Admin SDK ──────────────────────────────────────────────────────
const SERVICE_ACCOUNT_PATH = path.join(__dirname, 'service-account.json');

// Credentials come, in order, from service-account.json next to this file, from
// FIREBASE_SERVICE_ACCOUNT (JSON) in the environment, or from the runtime's
// default credentials (Cloud Functions). Never silently run without them:
// verifyIdToken() and Firestore both fail and every token would look invalid.
function loadServiceAccount() {
  if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
    try {
      return { source: 'service-account.json', account: JSON.parse(fs.readFileSync(SERVICE_ACCOUNT_PATH, 'utf8')) };
    } catch (error) {
      console.error('[admin] service-account.json invalido:', error.message);
    }
  }
  const fromEnv = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
  if (fromEnv.trim()) {
    try {
      return { source: 'env', account: JSON.parse(fromEnv) };
    } catch (error) {
      console.error('[admin] FIREBASE_SERVICE_ACCOUNT invalido:', error.message);
    }
  }
  return { source: '', account: null };
}

const loadedCredentials = loadServiceAccount();
const ADMIN_CREDENTIALS = loadedCredentials.account
  ? loadedCredentials.source
  : process.env.GOOGLE_APPLICATION_CREDENTIALS
    ? 'GOOGLE_APPLICATION_CREDENTIALS'
    : 'application-default';

try {
  if (loadedCredentials.account) {
    admin.initializeApp({ credential: admin.credential.cert(loadedCredentials.account) });
  } else {
    admin.initializeApp();
  }
} catch (error) {
  console.error('[admin] falha ao inicializar o Firebase Admin:', error.message);
}

if (!loadedCredentials.account && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.warn('[admin] sem service-account.json; usando credenciais padrao do ambiente.');
}

// ── SMTP config (Hostinger) ─────────────────────────────────────────────────
const SMTP_HOST = process.env.SMTP_HOST || 'smtp.hostinger.com';
const SMTP_PORT = Number(process.env.SMTP_PORT) || 465;
const SMTP_USER = process.env.SMTP_USER || 'no-reply@previsa.site';
const SMTP_PASS = process.env.SMTP_PASS || '';
const FROM_EMAIL = process.env.FROM_EMAIL || 'no-reply@previsa.site';
const FROM_NAME = process.env.FROM_NAME || 'Previsa';
const APP_URL = process.env.APP_URL || 'https://previsa.web.app';

// Personal Meu Pluggy integration. Keep all Pluggy credentials server-side and
// scope this endpoint to the single Firebase account configured by the owner.
const PLUGGY_CLIENT_ID = process.env.PLUGGY_CLIENT_ID || '';
const PLUGGY_CLIENT_SECRET = process.env.PLUGGY_CLIENT_SECRET || '';
// Sensitive values live in Secret Manager in production. The Functions runtime
// injects them as environment variables before this module is evaluated.
const PLUGGY_CLIENT_SECRET_PARAM = defineSecret ? defineSecret('PLUGGY_CLIENT_SECRET') : null;
const SMTP_PASS_PARAM = defineSecret ? defineSecret('SMTP_PASS') : null;
const PLUGGY_OWNER_EMAIL = 'bruno.fagundes.paixao@gmail.com';
let pluggyApiKeyCache = { value: '', expiresAt: 0 };

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_PORT === 465,
  auth: {
    user: SMTP_USER,
    pass: SMTP_PASS,
  },
});

async function getPluggyApiKey() {
  if (pluggyApiKeyCache.value && pluggyApiKeyCache.expiresAt > Date.now() + 60_000) {
    return pluggyApiKeyCache.value;
  }
  const response = await fetch('https://api.pluggy.ai/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: PLUGGY_CLIENT_ID, clientSecret: PLUGGY_CLIENT_SECRET }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.apiKey) throw new Error('Não foi possível autenticar na Pluggy.');
  pluggyApiKeyCache = { value: data.apiKey, expiresAt: Date.now() + 110 * 60_000 };
  return data.apiKey;
}

async function pluggyGet(pathname, apiKey) {
  const response = await fetch(`https://api.pluggy.ai${pathname}`, {
    headers: { 'X-API-KEY': apiKey },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = data.codeDescription || data.code || 'UNKNOWN_ERROR';
    const error = new Error(`Pluggy ${response.status} (${code}) em ${pathname.split('?')[0]}`);
    error.pluggyStatus = response.status;
    error.pluggyCode = code;
    throw error;
  }
  return data;
}

async function pluggyPost(pathname, apiKey, payload) {
  const response = await fetch(`https://api.pluggy.ai${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-KEY': apiKey },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = data.codeDescription || data.code || 'UNKNOWN_ERROR';
    const error = new Error(`Pluggy ${response.status} (${code}) em ${pathname}`);
    error.pluggyStatus = response.status;
    error.pluggyCode = code;
    throw error;
  }
  return data;
}

async function requirePluggyOwner(req, res, next) {
  try {
    const authorization = req.headers.authorization || '';
    const idToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!idToken) return res.status(401).json({ error: 'Faca login para continuar.' });
    const decoded = await admin.auth().verifyIdToken(idToken);
    if ((decoded.email || '').toLowerCase() !== PLUGGY_OWNER_EMAIL || decoded.email_verified !== true) {
      return res.status(403).json({ error: 'A integracao Pluggy esta disponivel apenas para a conta autorizada.' });
    }
    req.pluggyUser = decoded;
    next();
  } catch (error) {
    console.error('[pluggy] falha ao validar o token:', error.code || '', error.message);
    res.status(401).json({
      error: 'Sessao invalida ou expirada. Entre novamente.',
      details: error.code || error.message,
      credentials: ADMIN_CREDENTIALS,
    });
  }
}

function pluggyConnectionsRef(uid) {
  return admin.firestore().collection('users').doc(uid).collection('pluggyConnections');
}

async function listPluggyTransactions(accountId, apiKey, dateFrom, dateTo) {
  const params = new URLSearchParams({ accountId });
  if (dateFrom) params.set('dateFrom', dateFrom);
  if (dateTo) params.set('dateTo', dateTo);
  let next = '/v2/transactions?' + params.toString();
  const results = [];
  for (let page = 0; next && page < 100; page += 1) {
    const data = await pluggyGet(next, apiKey);
    results.push(...(data.results || []));
    // Pluggy returns `next` as a query string (for example `?accountId=...&after=...`),
    // so resolve it against the v2 transactions endpoint, not the API root.
    const nextUrl = data.next ? new URL(data.next, 'https://api.pluggy.ai/v2/transactions') : null;
    next = nextUrl ? nextUrl.pathname + nextUrl.search : '';
  }
  return results;
}

function getPluggyTransactionDescription(transaction) {
  const originalDescription = transaction.description || transaction.descriptionRaw || 'Movimentação bancária';
  const description = originalDescription
    .replace(/^transfer[eê]ncia enviada\s*\/\s*/i, '')
    .replace(/\s*\|\s*/g, ' | ')
    .trim();
  return { originalDescription, description: description || originalDescription };
}

app.post('/api/pluggy/connect-token', requirePluggyOwner, async (req, res) => {
  try {
    if (!PLUGGY_CLIENT_ID || !PLUGGY_CLIENT_SECRET) return res.status(503).json({ error: 'Pluggy is not configured on the server.' });
    const apiKey = await getPluggyApiKey();
    const result = await pluggyPost('/connect_token', apiKey, {
      options: {
        clientUserId: req.pluggyUser.uid,
        avoidDuplicates: true,
        products: ['ACCOUNTS', 'CREDIT_CARDS', 'TRANSACTIONS'],
      },
    });
    res.json({ accessToken: result.accessToken });
  } catch (error) {
    console.error('[pluggy] connect token failed:', error.message);
    res.status(502).json({ error: 'Could not start a Pluggy connection.' });
  }
});

app.post('/api/pluggy/connections', requirePluggyOwner, async (req, res) => {
  try {
    const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId : '';
    if (!/^[0-9a-f-]{36}$/i.test(itemId)) return res.status(400).json({ error: 'Invalid connection ID.' });
    const apiKey = await getPluggyApiKey();
    const item = await pluggyGet(`/items/${encodeURIComponent(itemId)}`, apiKey);
    // This endpoint is owner-only. Accept legacy Items from this Pluggy app,
    // created before clientUserId was assigned, so the owner can migrate them.
    if (item.clientUserId && item.clientUserId !== req.pluggyUser.uid) {
      return res.status(403).json({ error: 'This connection does not belong to this Previsa account.' });
    }
    const connection = {
      itemId,
      name: item.connector?.name || 'Financial institution',
      status: item.executionStatus || item.status || 'PENDING',
      createdAt: item.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await pluggyConnectionsRef(req.pluggyUser.uid).doc(itemId).set(connection, { merge: true });
    res.json({ connection });
  } catch (error) {
    console.error('[pluggy] connection registration failed:', error.message);
    res.status(error.pluggyStatus === 404 ? 404 : 502).json({ error: 'Could not save the connection. Refresh the list and try again.' });
  }
});

app.get('/api/pluggy/connections', requirePluggyOwner, async (req, res) => {
  try {
    const snapshot = await pluggyConnectionsRef(req.pluggyUser.uid).orderBy('createdAt', 'desc').get();
    res.json({ connections: snapshot.docs.map((doc) => doc.data()) });
  } catch (error) {
    console.error('[pluggy] connections list failed:', error.message);
    res.status(500).json({ error: 'Could not load Pluggy connections.' });
  }
});

app.get('/api/pluggy/accounts', requirePluggyOwner, async (req, res) => {
  try {
    if (!PLUGGY_CLIENT_ID || !PLUGGY_CLIENT_SECRET) {
      return res.status(503).json({ error: 'Pluggy is not configured on the server.' });
    }
    const apiKey = await getPluggyApiKey();
    const connectionSnapshot = await pluggyConnectionsRef(req.pluggyUser.uid).get();
    const connectionDocs = connectionSnapshot.docs;
    const accountPages = await Promise.all(connectionDocs.map((doc) =>
      pluggyGet(`/accounts?itemId=${encodeURIComponent(doc.id)}&pageSize=500`, apiKey)
    ));
    const accounts = accountPages.flatMap((page, index) => (page.results || [])
      .filter((account) => ['BANK', 'CREDIT'].includes(account.type))
      .map((account) => ({
        id: account.id,
        name: account.name || 'Conta Pluggy',
        number: account.number || '',
        type: account.type,
        subtype: account.subtype || '',
        itemName: connectionDocs[index].data().name || 'Instituição conectada',
        currencyCode: account.currencyCode || 'BRL',
      })));
    res.json({ accounts });
  } catch (error) {
    console.error('[pluggy] card accounts list failed:', error.message);
    res.status(502).json({ error: 'Could not load the connected Pluggy card accounts.' });
  }
});

app.post('/api/pluggy/income-candidates', requirePluggyOwner, async (req, res) => {
  try {
    if (!PLUGGY_CLIENT_ID || !PLUGGY_CLIENT_SECRET) {
      return res.status(503).json({ error: 'A integra��o pessoal com Meu Pluggy ainda n�o est� configurada no servidor.' });
    }
    const { dateFrom, dateTo } = req.body || {};
    const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    if ((dateFrom && !validDate(dateFrom)) || (dateTo && !validDate(dateTo))) {
      return res.status(400).json({ error: 'Informe o período das movimentações no formato AAAA-MM-DD.' });
    }
    if (dateFrom && dateTo && dateFrom > dateTo) {
      return res.status(400).json({ error: 'A data inicial precisa ser anterior à data final.' });
    }

    const apiKey = await getPluggyApiKey();
    const connectionSnapshot = await pluggyConnectionsRef(req.pluggyUser.uid).get();
    const accounts = [];
    for (const itemId of connectionSnapshot.docs.map((doc) => doc.id)) {
      const data = await pluggyGet(`/accounts?itemId=${encodeURIComponent(itemId)}&pageSize=500`, apiKey);
      accounts.push(...(data.results || []));
    }

    const transactionsByAccount = await Promise.all(accounts.map(async (account) => ({
      account,
      transactions: await listPluggyTransactions(account.id, apiKey, dateFrom, dateTo),
    })));
    const candidates = transactionsByAccount.flatMap(({ account, transactions }) => transactions
      .filter((transaction) => {
        if (!['BANK', 'CREDIT'].includes(account.type)) return false;
        if (!['CREDIT', 'DEBIT'].includes(transaction.type)) return false;
        // Keep pending bank transactions too: recent debit-card authorizations
        // may be returned as PENDING before the institution settles them.
        // On cards, only DEBIT is a purchase. CREDIT is a payment/refund.
        if (account.type === 'CREDIT' && transaction.type !== 'DEBIT') return false;
        return true;
      })
      .map((transaction) => {
        const metadata = transaction.creditCardMetadata || {};
        const descriptions = getPluggyTransactionDescription(transaction);
        return {
          id: transaction.id,
          date: transaction.date,
          amount: Math.abs(Number(transaction.amount ?? transaction.amountInAccountCurrency) || 0),
          ...descriptions,
          account: account.name || account.type || 'Conta bancária',
          accountId: account.id,
          accountType: account.type,
          accountSubtype: account.subtype || '',
          accountNumber: account.number || '',
          direction: transaction.type,
          status: transaction.status || '',
          currencyCode: transaction.currencyCode || account.currencyCode || 'BRL',
          installmentNumber: metadata.installmentNumber ?? transaction.installmentNumber ?? null,
          totalInstallments: metadata.totalInstallments ?? transaction.totalInstallments ?? null,
          purchaseDate: metadata.purchaseDate || transaction.purchaseDate || null,
          billId: metadata.billId || transaction.billId || null,
        };
      })
      .filter((transaction) => transaction.amount > 0 && transaction.date && transaction.currencyCode === 'BRL'))
      // Results arrive grouped by account. Sort across all accounts so recent
      // card purchases aren't hidden behind an older bank-account history.
      .sort((left, right) => new Date(right.date).getTime() - new Date(left.date).getTime());

    res.json({
      accounts: accounts.map((account) => ({
        id: account.id,
        name: account.name || account.type,
        type: account.type,
        subtype: account.subtype || '',
        number: account.number || '',
        currencyCode: account.currencyCode || 'BRL',
      })),
      transactions: candidates,
    });
  } catch (error) {
    console.error('[pluggy] import preview failed:', error.message);
    const status = error.pluggyStatus === 401 || error.pluggyStatus === 403 ? 502 : 500;
    res.status(status).json({ error: error.message || 'Não foi possível consultar as entradas bancárias.' });
  }
});

// ── Email template ──────────────────────────────────────────────────────────
function buildVerificationEmailHtml(link) {
  return `
<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Confirme seu e-mail - Previsa</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f6fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f6fa;padding:32px 16px">
    <tr>
      <td align="center">
        <table width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%">
          <tr>
            <td align="center" style="padding-bottom:24px">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" style="vertical-align:middle;margin-right:8px">
                <rect x="2" y="4" width="4" height="16" rx="1" fill="#1f5cc2"/>
                <rect x="10" y="8" width="4" height="12" rx="1" fill="#1f5cc2"/>
                <rect x="18" y="2" width="4" height="20" rx="1" fill="#1f5cc2"/>
              </svg>
              <span style="font-size:28px;font-weight:700;color:#1a2332;vertical-align:middle">Previsa</span>
              <span style="display:block;font-size:13px;color:#74869f;margin-top:4px">Gestão financeira com previsibilidade</span>
            </td>
          </tr>
          <tr>
            <td style="background-color:#ffffff;border-radius:12px;padding:40px 32px;box-shadow:0 1px 3px rgba(0,0,0,0.08)">
              <h1 style="margin:0 0 8px;font-size:22px;color:#1a2332;font-weight:600">Confirme seu e-mail</h1>
              <p style="margin:0 0 24px;font-size:15px;color:#4a5568;line-height:1.5">
                Bem-vindo ao <strong>Previsa</strong>! Clique no botão abaixo para verificar seu e-mail
                e começar a gerenciar suas finanças com previsibilidade.
              </p>
              <table cellpadding="0" cellspacing="0" style="margin-bottom:24px">
                <tr>
                  <td align="center" style="border-radius:8px;background-color:#1168d9;padding:14px 32px">
                    <a href="${link}" target="_blank"
                       style="color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;display:inline-block">
                      Verificar e-mail
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 16px;font-size:13px;color:#74869f;line-height:1.5">
                Se o botão não funcionar, copie e cole o link abaixo no seu navegador:
              </p>
              <p style="margin:0 0 0;font-size:12px;color:#74869f;word-break:break-all;line-height:1.5">
                <a href="${link}" style="color:#1168d9;text-decoration:underline">${link}</a>
              </p>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding-top:24px">
              <p style="margin:0;font-size:12px;color:#a0aec0;line-height:1.5">
                Se voc\u00ea n\u00e3o criou uma conta no Previsa, ignore este e-mail.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
}

// ── Routes ──────────────────────────────────────────────────────────────────

app.post('/api/send-verification', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'O campo "email" é obrigatório.' });
    }

    const actionCodeSettings = {
      url: APP_URL,
      handleCodeInApp: false,
    };

    const link = await admin.auth().generateEmailVerificationLink(email, actionCodeSettings);
    const html = buildVerificationEmailHtml(link);

    await transporter.sendMail({
      from: `"${FROM_NAME}" <${FROM_EMAIL}>`,
      to: email,
      subject: 'Confirme seu e-mail - Previsa',
      html,
    });

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Erro ao enviar e-mail de verificação.' });
  }
});

// ── Welcome email template ──────────────────────────────────────────────────

function buildWelcomeEmailHtml(name) {
  return `
<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bem-vindo ao Previsa - Beta</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f6fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f6fa;padding:32px 16px">
    <tr>
      <td align="center">
        <table width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%">
          <tr>
            <td align="center" style="padding-bottom:24px">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" style="vertical-align:middle;margin-right:8px">
                <rect x="2" y="4" width="4" height="16" rx="1" fill="#1f5cc2"/>
                <rect x="10" y="8" width="4" height="12" rx="1" fill="#1f5cc2"/>
                <rect x="18" y="2" width="4" height="20" rx="1" fill="#1f5cc2"/>
              </svg>
              <span style="font-size:28px;font-weight:700;color:#1a2332;vertical-align:middle">Previsa</span>
              <span style="display:block;font-size:13px;color:#74869f;margin-top:4px">Gestão financeira com previsibilidade</span>
            </td>
          </tr>
          <tr>
            <td style="background-color:#ffffff;border-radius:12px;padding:40px 32px;box-shadow:0 1px 3px rgba(0,0,0,0.08)">
              <h1 style="margin:0 0 16px;font-size:22px;color:#1a2332;font-weight:600">
                Ol\u00e1, ${name}!
              </h1>
              <p style="margin:0 0 16px;font-size:15px;color:#4a5568;line-height:1.5">
                Voc\u00ea foi selecionado para participar do <strong>beta fechado do Previsa</strong>!
              </p>
              <p style="margin:0 0 16px;font-size:15px;color:#4a5568;line-height:1.5">
                O Previsa \u00e9 um gestor financeiro pessoal que ajuda voc\u00ea a enxergar para onde o
                seu dinheiro vai, m\u00eas a m\u00eas, antes de acontecer. Com ele, voc\u00ea pode:
              </p>
              <ul style="margin:0 0 24px;padding-left:20px;font-size:14px;color:#4a5568;line-height:1.6">
                <li>Registrar entradas, sa\u00eddas e investimentos</li>
                <li>Projetar seu saldo para at\u00e9 24 meses</li>
                <li>Acompanhar gastos por cart\u00e3o de cr\u00e9dito com previs\u00e3o de fatura</li>
                <li>Definir metas de gasto e receber alertas</li>
                <li>Simular cen\u00e1rios de redu\u00e7\u00e3o de renda</li>
              </ul>
              <table cellpadding="0" cellspacing="0" style="margin-bottom:24px">
                <tr>
                  <td align="center" style="border-radius:8px;background-color:#1168d9;padding:14px 32px">
                    <a href="${APP_URL}" target="_blank"
                       style="color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;display:inline-block">
                      Acessar o Previsa
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 0;font-size:13px;color:#74869f;line-height:1.5">
                Seu acesso j\u00e1 est\u00e1 liberado. Basta criar sua conta com o e-mail que recebeu
                esta mensagem e come\u00e7ar a usar.
              </p>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding-top:24px">
              <p style="margin:0;font-size:12px;color:#a0aec0;line-height:1.5">
                D\u00favidas? Responda a este e-mail ou entre em contato pelo Instagram.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
}

app.post('/api/send-welcome', async (req, res) => {
  try {
    const { email, name } = req.body;

    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'O campo "email" é obrigatório.' });
    }
    if (!name || typeof name !== 'string') {
      return res.status(400).json({ error: 'O campo "name" é obrigatório.' });
    }

    const html = buildWelcomeEmailHtml(name);

    await transporter.sendMail({
      from: `"${FROM_NAME}" <${FROM_EMAIL}>`,
      to: email,
      subject: `Bem-vindo ao Previsa, ${name}!`,
      html,
    });

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Erro ao enviar e-mail de boas-vindas.' });
  }
});

// ── Health check ────────────────────────────────────────────────────────────

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', adminCredentials: ADMIN_CREDENTIALS });
});

// ── Cloud Functions ─────────────────────────────────────────────────────────
// Firebase Hosting rewrites /api/** to this function, so the app can call
// https://previsa.site/api/... on its own origin.

if (onRequest) {
  exports.api = onRequest(
    {
      region: 'southamerica-east1',
      secrets: [PLUGGY_CLIENT_SECRET_PARAM, SMTP_PASS_PARAM],
      timeoutSeconds: 60,
      memory: '512MiB',
    },
    app
  );
}

// ── Start (plain Node hosting and local) ────────────────────────────────────
// Hostinger loads this file with require() and expects listen() during load, so
// the condition cannot depend on require.main. Only skip listen() inside the
// Cloud Functions runtime, which sets FUNCTION_TARGET / K_SERVICE and serves
// `app` through the exported `api` handler instead.

const inFunctionsRuntime = Boolean(
  process.env.FUNCTION_TARGET || process.env.K_SERVICE || process.env.FUNCTION_SIGNATURE_TYPE
);

if (!inFunctionsRuntime) {
  const PORT = process.env.PORT || 3001;
  app.listen(PORT, () => {
    console.log(`Previsa server running on port ${PORT}`);
  });
}
