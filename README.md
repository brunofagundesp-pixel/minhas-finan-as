# Previsa

This project was generated with [Angular CLI](https://github.com/angular/angular-cli) version 15.2.11.

## Development server

Run `ng serve` for a dev server. Navigate to `http://localhost:4200/`. The application will automatically reload if you change any of the source files.

## Code scaffolding

Run `ng generate component component-name` to generate a new component. You can also use `ng generate directive|pipe|service|class|guard|interface|enum|module`.

## Build

Run `ng build` to build the project. The build artifacts will be stored in the `dist/` directory.

## Running unit tests

Run `ng test` to execute the unit tests via [Karma](https://karma-runner.github.io).

## Running end-to-end tests

Run `ng e2e` to execute the end-to-end tests via a platform of your choice. To use this command, you need to first add a package that implements end-to-end testing capabilities.

## Further help

To get more help on the Angular CLI use `ng help` or go check out the [Angular CLI Overview and Command Reference](https://angular.io/cli) page.

## Security notes

- Never commit Firebase service account keys to the repository.
- Use `GOOGLE_APPLICATION_CREDENTIALS` pointing to a local file outside this project when running admin scripts.
- Files like `service-account.json`, `*.key.json`, `*.pem` and `secrets/` are ignored by `.gitignore`.

### Migration script credential setup (Windows PowerShell)

```powershell
$env:GOOGLE_APPLICATION_CREDENTIALS="C:\secrets\firebase-admin.json"
node migrate-firestore.mjs <SEU_UID>
```

If a service account key was exposed previously, rotate/revoke it immediately in Google Cloud Console and audit project access logs.

## Back-end (Firebase Functions)

O back-end do Previsa (e-mails de verificação/boas-vindas e a integração Meu Pluggy) roda em uma única Cloud Function `api`, publicada a partir da pasta `server/`. O Firebase Hosting encaminha `https://previsa.site/api/**` para ela, então o app chama a própria origem e não depende mais do app Node em `email.previsa.site`. Localmente a mesma pasta continua rodando com `npm run start:server` (porta 3001).

Configuração única dos segredos (Secret Manager):

```bash
firebase functions:secrets:set PLUGGY_CLIENT_SECRET
firebase functions:secrets:set SMTP_PASS
```

Crie `server/.env` (ignorado pelo git) com as variáveis não sensíveis:

```
PLUGGY_CLIENT_ID=...
SMTP_HOST=smtp.hostinger.com
SMTP_PORT=465
SMTP_USER=no-reply@previsa.site
FROM_EMAIL=no-reply@previsa.site
FROM_NAME=Previsa
APP_URL=https://previsa.site
```

Deploy (Cloud Functions exige o plano Blaze; publique a function antes do front, porque o front novo chama `/api`):

```bash
npm run deploy:api      # function api
npm run deploy          # build Angular + Firebase Hosting
```

Verificação: `curl -i https://previsa.site/api/health` deve devolver `{"status":"ok"}` e `curl -i -X POST https://previsa.site/api/pluggy/connect-token` deve devolver 401 (rota existe, falta login).

## Meu Pluggy pessoal (gratuito)

Esta integração é para uso pessoal, com as conexões do próprio titular no Meu Pluggy. Débitos e créditos de contas bancárias entram como despesas e entradas. Compras de cartão podem ser associadas a um cartão do Previsa; quando o banco informa parcela atual e total de parcelas, as parcelas restantes são projetadas. Confira a lista antes de importar. As conexões Open Finance variam: o número das parcelas e o total da compra podem não ser fornecidos, e nesses casos a compra é importada como avulsa.

1. Conecte suas contas bancárias em [Meu Pluggy](https://meu.pluggy.ai/).
2. Configure uma vez as credenciais da aplicação Pluggy no ambiente seguro do back-end: `PLUGGY_CLIENT_ID` em `server/.env` e `PLUGGY_CLIENT_SECRET` como secret (`firebase functions:secrets:set PLUGGY_CLIENT_SECRET`). Não configure item IDs nem UID de usuário.
3. Em desenvolvimento local, defina as duas credenciais no PowerShell antes de iniciar o servidor:

```powershell
$env:PLUGGY_CLIENT_ID="..."
$env:PLUGGY_CLIENT_SECRET="..."
npm run start:server
```

4. Inicie o Angular em outro terminal com `npm start` e entre no Previsa com `bruno.fagundes.paixao@gmail.com`. Em Configurações, use **Conectar conta bancária** e escolha **MeuPluggy**. Os IDs das conexões são salvos pelo servidor na conta do usuário; o client secret nunca vai para o navegador.

Esta configuração está restrita à conta autorizada e ao uso pessoal do Meu Pluggy. Não habilite para outras contas do Previsa sem migrar para o plano comercial da Pluggy.
