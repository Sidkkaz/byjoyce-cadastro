# Byjoyce Cadastro

Sistema de automação segura de cadastro de produtos e estoque para a loja **By joyce**, integrando **WhatsApp -> Evolution API v2 -> n8n -> Backend (Node.js 24 + Fastify + SQLite WAL + Redis) -> Painel Web (React) -> Aprovação Humana -> Bling API v3**.

## Arquitetura do Monorepo

- `packages/shared` (`@byjoyce/shared`): Tipos TypeScript, schemas Zod, máquina de estados, `DomainConfig` (padrões extraídos de `Cadastro Lote 1.xlsx`), contratos da API interna, eventos de auditoria e DTOs verificados da Bling API v3.
- `apps/backend` (`@byjoyce/backend`): Servidor Fastify 5, persistência SQLite WAL (`node:sqlite`), Redis (`ioredis`), parser determinístico + fallback LLM, alocador sequencial seguro de SKU, cliente Bling API v3 + OAuth2 cifrado (AES-256-GCM) e orquestrador Saga com verificação pós-commit de estoque.
- `apps/web` (`@byjoyce/web`): Painel operacional Vite + React + TypeScript para revisão, edição, aprovação e reconciliação de rascunhos.
- `n8n/workflow-evolution-to-backend.json`: Workflow n8n exportável (estritamente orquestração fina com filtro de eventos, normalização e assinatura HMAC-SHA256).
- `docs/`:
  - [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — Arquitetura técnica, regras da loja, máquina de estados, saga e segurança.
  - [`docs/BLING_CONTRACTS.md`](./docs/BLING_CONTRACTS.md) — Contratos verificados da Bling API v3 (OAuth2 + JWT, produtos, variações, depósitos, estoque e limites).
  - [`docs/OPENAPI.yaml`](./docs/OPENAPI.yaml) — Especificação OpenAPI 3.0 da API REST interna.

## Pré-requisitos

- **Node.js 24+** (`v24.12.0` testado com `node:sqlite` nativo em modo WAL).
- **Redis 7+** (via `docker compose up -d redis` ou instância local).

## Configuração Rápida

1. Copie o template de ambiente e configure as variáveis obrigatórias:
   ```bash
   cp .env.example .env
   ```
2. Instale dependências e compile os contratos compartilhados:
   ```bash
   npm install
   npm run build:shared
   ```
3. Suba a infraestrutura local ou em containers:
   ```bash
   docker compose up -d redis
   npm run dev:backend
   npm run dev:web
   ```
4. Importe `n8n/workflow-evolution-to-backend.json` no n8n e configure as variáveis de ambiente do n8n:
   - `BYJOYCE_BACKEND_URL` (ex.: `http://host.docker.internal:3001`)
   - `BYJOYCE_INGEST_HMAC_SECRET` (idêntico ao `INGEST_HMAC_SECRET` do backend)
   - `BYJOYCE_EVOLUTION_WEBHOOK_SECRET` (opcional, recomendado em produção — valida `apikey` ou `x-evolution-secret` recebido da Evolution API)
   - `BYJOYCE_EVOLUTION_INSTANCE` (opcional)
   - `BYJOYCE_ALLOWED_SENDERS` (opcional, lista separada por vírgula de JIDs autorizados)

## Scripts Disponíveis

| Script | Descrição |
|---|---|
| `npm run build:shared` | Compila `@byjoyce/shared` (`dist/*.js` + `dist/*.d.ts`) |
| `npm run typecheck:shared` | Verifica tipos de `@byjoyce/shared` |
| `npm run test:shared` | Executa testes unitários dos contratos e máquina de estados |
| `npm run build` | Compila shared, backend e web |
| `npm run test` | Executa testes do monorepo |
| `npm run dev:backend` | Inicia o backend em modo watch (`tsx`) |
| `npm run dev:web` | Inicia o painel React (`vite`) |
