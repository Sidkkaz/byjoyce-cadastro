# Byjoyce Cadastro — Arquitetura Técnica

## 1. Objetivo e Escopo

O **Byjoyce Cadastro** automatiza com segurança o cadastro de produtos e estoque da loja **By joyce** no **Bling ERP (API v3)** a partir de mensagens e fotos enviadas via WhatsApp, mantendo **revisão e aprovação humana obrigatória** antes de qualquer mutação no Bling.

Fluxo ponta a ponta:

```text
WhatsApp
  -> Evolution API v2 (webhook messages.upsert)
  -> n8n (orquestração fina: filtro, normalização, assinatura HMAC)
  -> Backend Node.js 24 + Fastify (ingestão idempotente, parsing, cálculo/reserva de SKU, persistência SQLite WAL + Redis)
  -> Web UI React (fila de rascunhos, revisão/edição, visualização de SKU/variações/estoque, aprovação explícita)
  -> Backend Commit Saga (OAuth2 Bling v3, POST /produtos, POST /estoques, GET /estoques/saldos)
  -> Bling API v3 (https://api.bling.com.br/Api/v3)
```

### Princípios Arquiteturais Invioláveis

1. **Zero escrita automática no Bling a partir do WhatsApp**: toda mensagem recebida gera exclusivamente um rascunho (`DRAFT_READY` ou `NEEDS_REVIEW`). Somente uma ação explícita do operador (`POST /api/v1/drafts/:id/approve`) inicia o commit.
2. **n8n estritamente como orquestrador fino**: n8n não gera SKU, não calcula preços, não acessa banco de dados e não chama o Bling. Ele apenas filtra eventos inválidos, normaliza o payload e assina a chamada HTTP com HMAC-SHA256.
3. **Domínio configurável**: padrões da loja (marca, NCM, CEST, dimensões, prefixos de SKU) vivem em `DomainConfig` (`@byjoyce/shared` + variáveis de ambiente) — nunca hardcoded de forma oculta.
4. **Concorrência segura e idempotência de ponta a ponta**: deduplicação por `messageId` na ingestão, travas distribuídas e reserva atômica de SKU em Redis, *optimistic locking* (`expectedVersion`) nas edições/aprovações e reconciliação pós-commit contra o Bling.
5. **Verificação obrigatória de estoque pós-criação**: `POST /produtos` não define saldo inicial no Bling v3; após criar o produto/variações, o backend posta lançamentos em `POST /estoques` e verifica o saldo real em `GET /estoques/saldos`.

---

## 2. Regras de Negócio da Loja (Extraídas de `Cadastro Lote 1.xlsx` e Workflow Legado)

Análise dos 73 registros reais de `Cadastro Lote 1.xlsx` (aba `produtos`, 59 colunas Bling) e do workflow n8n legado (`Cadastrar produtos WhatsApp no Google Sheets`):

### 2.1 Defaults da Loja (`DEFAULT_BYJOYCE_DOMAIN_CONFIG`)

| Campo | Valor Padrão | Mapeamento Bling API v3 | Observação |
|---|---|---|---|
| Marca | `By joyce` | `marca` | Configurável via `STORE_BRAND` |
| Unidade | `UN` | `unidade` | Configurável via `STORE_DEFAULT_UNIT` |
| Tipo | Produto | `tipo: "P"` | — |
| Situação | Ativo | `situacao: "A"` | — |
| Formato | Simples / Com Variações | `formato: "S"` ou `"V"` | `"V"` quando `variations.length > 0` |
| Condição | Novo | `condicao: 1` | `0=Não especificado, 1=Novo, 2=Usado` |
| Produção | Terceiros | `tipoProducao: "T"` | `P=Própria, T=Terceiros` |
| Tipo do item (SPED) | Mercadoria para Revenda | `tributacao.spedTipoItem: "00"` | — |
| NCM | `7117.90.00` | `tributacao.ncm` | Outras bijuterias |
| CEST | `28.058.00` | `tributacao.cest` | Nota: linhas 71–74 da planilha continham erro de auto-incremento do Excel (`.01`..`.04`); o valor real é `28.058.00` |
| Origem | `0` (Nacional) | `tributacao.origem` | — |
| Dimensões (L × A × P) | `11 × 6 × 16 cm` | `dimensoes.{largura,altura,profundidade,unidadeMedida:1}` | `unidadeMedida: 1` = Centímetro |
| Peso padrão | `0.05 kg` | `pesoLiquido`, `pesoBruto` | Extraído da mensagem (`g` convertido para `kg`); se ausente, aplica default e emite alerta `WARNING` |
| Itens p/ caixa | `1` | `itensPorCaixa` | — |
| Volumes | `1` | `volumes` | — |
| Cross-Docking | `0` dias | `estoque.crossdocking` | Metadado dentro de `estoque` (não define saldo) |
| Frete Grátis | `false` (`NÃO`) | `freteGratis` | Configurável |
| Descrição Curta | `<p>.</p>` | `descricaoCurta` | Mantido por compatibilidade com loja |
| Clonar dados do pai | `true` (`SIM`) | `variacoes[].variacao.produtoPai.cloneInfo` | Aplicado às variações |

### 2.2 Convenção Real de SKU e Variações

1. **Prefixos de SKU Pai** (determinados pelo título/categoria normalizado sem acentos, em maiúsculas):
   - `CJT` — Conjunto / Kit (`CJT-079`, `CJT-080`)
   - `CLR` — Colar / Choker / Gargantilha (`CLR-133` .. `CLR-146`)
   - `PLS` — Pulseira (`PLS-071`)
   - `BRC` — Bracelete
   - `BRN` — Brinco / Argola
   - `ANL` — Anel / Aliança
   - `TRN` — Tornozeleira
   - `PRD` — Fallback configurável (emite `WARNING` para revisão humana)
2. **Formato do SKU Pai**: `<PREFIXO>-<SEQUENCIAL_ZERO_PADDED>` com mínimo de 3 dígitos (ex.: `CLR-147`, `PLS-072`).
3. **Cálculo Seguro do Próximo SKU**:
   - O backend varre o catálogo real do Bling (`GET /produtos` paginado + variações quando aplicável), extrai todos os SKUs compatíveis com `^<PREFIXO>-(\d+)` (ignorando sufixos de variação), obtém `max(n) + 1`, verifica reservas ativas no Redis e adquire uma **reserva atômica** (`SET NX EX`) para o SKU proposto.
   - Antes do commit (`POST /produtos`), o backend revalida unicidade do SKU pai e de todos os SKUs filhos contra o Bling (`GET /produtos?codigos[]=...`) sob lock distribuído de prefixo.
4. **Formato do SKU de Variação**:
   - Padrão real observado na planilha: `<SKU_PAI> <SUFIXO>` (separador espaço configurável via `STORE_SKU_VARIATION_SEPARATOR`). Ex.: `CLR-136 D`, `CLR-136 P`, `CLR-139 MARS`, `CLR-145 VERDE MUSGO`.
   - O gerador cria sufixos determinísticos e sem colisão dentro do mesmo produto pai (ex.: `VERDE` e `VERMELHO` não colidem no mesmo pai) e permite edição manual pelo operador no painel.
5. **Nome da Variação no Bling**:
   - Padrão `COR:<VALOR>` (ex.: `COR:DOURADO`, `COR:AZUL MARINHO`).
6. **Regra de Estoque Pai vs. Variação**:
   - Produto simples (`formato: "S"`): estoque inicial lançado no próprio produto criado.
   - Produto com variações (`formato: "V"`): estoque do produto pai é **sempre 0**; estoque inicial é lançado exclusivamente para cada variação filha (`quantity > 0`) usando o `id` retornado pelo Bling.
7. **Validações Automáticas de Qualidade (prevenção de erros humanos vistos na planilha)**:
   - Bloqueante (`ERROR`): nome ausente, SKU vazio/inválido, SKUs duplicados no rascunho, preço de venda `<= 0`, formato `V` sem variações, formato `V` com quantidade > 0 no pai, quantidade negativa.
   - Alerta (`WARNING`, leva a `NEEDS_REVIEW`): custo `= 0` (ocorreu na linha 72 da planilha), preço de venda `<=` custo, peso bruto `<` peso líquido ou divergência > 3x (ocorreu na linha 45: `PL=0.06` vs `PB=0.6`), peso ausente (usado default), prefixo fallback `PRD`, confiança `LOW`/`MEDIUM`.

---

## 3. Máquina de Estados da Operação

Definida em `packages/shared/src/state-machine.ts` e validada em toda transição na camada de persistência:

```text
RECEIVED -> PARSING -> DRAFT_READY | NEEDS_REVIEW
DRAFT_READY <-> NEEDS_REVIEW
DRAFT_READY | NEEDS_REVIEW -> APPROVED | CANCELLED | EXPIRED
APPROVED -> COMMITTING | CANCELLED
COMMITTING -> PRODUCTS_CREATED | FAILED | PARTIAL_SUCCESS | NEEDS_MANUAL_INTERVENTION
PRODUCTS_CREATED -> STOCK_SYNCING | COMPLETED (se estoque total = 0) | FAILED | PARTIAL_SUCCESS | NEEDS_MANUAL_INTERVENTION
STOCK_SYNCING -> STOCK_VERIFYING | PARTIAL_SUCCESS | FAILED | NEEDS_MANUAL_INTERVENTION
STOCK_VERIFYING -> COMPLETED | PARTIAL_SUCCESS | NEEDS_MANUAL_INTERVENTION
```

Estados recuperáveis (`FAILED`, `PARTIAL_SUCCESS`, `NEEDS_MANUAL_INTERVENTION`) suportam ações explícitas de **retry** (somente para passos idempotentes/pendentes) e **reconcile** (consulta o estado real no Bling via SKU e saldos antes de decidir retomar ou concluir).

---

## 4. Arquitetura de Componentes (Monorepo)

```text
Byjoyce Cadastro/
├── package.json                  # npm workspaces (Node 24)
├── tsconfig.base.json            # TypeScript strict compartilhado
├── docker-compose.yml            # redis + backend + web
├── .env.example                  # Variáveis de ambiente documentadas
├── packages/
│   └── shared/                   # @byjoyce/shared: contratos Zod, FSM, DomainConfig, Bling DTOs, Audit
├── apps/
│   ├── backend/                  # Fastify 5 + Zod + node:sqlite (WAL) + ioredis + pino
│   │   └── src/
│   │       ├── config/           # Env + DomainConfig loader
│   │       ├── db/               # SQLite WAL schema, migrations, repositories
│   │       ├── redis/            # Client, locks, SKU reservation, nonce/idempotency cache
│   │       ├── security/         # AES-256-GCM token crypto, HMAC verifier, operator auth
│   │       ├── parser/           # Deterministic WhatsApp parser + optional LLM fallback + validator
│   │       ├── sku/              # Bling catalog scanner + safe sequential allocator
│   │       ├── bling/            # OAuth2 manager, rate-limited HTTP client, products/deposits/stocks
│   │       ├── saga/             # Commit orchestrator, stock sync, post-commit verification, reconciliation
│   │       └── routes/           # /api/v1/{ingest,auth,drafts,operations,oauth/bling,deposits,health,ready}
│   └── web/                      # Vite + React 19 + TypeScript (painel operacional)
├── n8n/
│   └── workflow-evolution-to-backend.json
└── docs/
    ├── ARCHITECTURE.md
    ├── BLING_CONTRACTS.md
    └── OPENAPI.yaml
```

### Decisão de Persistência: `node:sqlite` (WAL) + Redis

- **SQLite WAL via `node:sqlite` (`DatabaseSync`)**: nativo no Node.js 24 (`v24.12.0` verificado no ambiente Windows), elimina dependência de compilação C++/node-gyp (`better-sqlite3`), oferece transações ACID síncronas e leitura concorrente com `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`.
- **Tabelas principais**:
  - `operations`: estado da FSM, `correlation_id`, `idempotency_key` (UNIQUE), `bling_parent_product_id`, contadores de retry, timestamps.
  - `drafts`: payload estruturado do produto pai, `version` (optimistic locking), status de estoque simples, `expires_at`.
  - `draft_variations`: variações normalizadas com `sku`, `bling_product_id`, `stock_status`, `stock_movement_id`, `stock_verified_quantity`.
  - `bling_tokens`: tokens OAuth2 cifrados em repouso com AES-256-GCM (`iv`, `auth_tag`, `ciphertext`), metadados de expiração e escopo.
  - `audit_events`: trilha imutável (*append-only*) com `correlation_id`, `operation_id`, `event_type`, `actor_type`, `previous_state`, `next_state`, `metadata` sanitizado.
  - `operator_sessions`: sessões autenticadas com hash de token e expiração.
- **Redis (`ioredis`)**:
  - Lock distribuído por prefixo de SKU (`lock:sku:prefix:<PREFIX>`).
  - Lock de commit por operação (`lock:op:commit:<operationId>`).
  - Lock de refresh OAuth (`lock:bling:oauth:refresh`) para evitar *refresh token race condition*.
  - Reserva temporária de SKUs (`sku:reserved:<SKU>` -> `draftId`) com TTL.
  - Cache de catálogo SKU do Bling (`bling:catalog:skus`) com TTL curto + invalidação explícita pós-commit.
  - Proteção anti-replay de nonces HMAC (`webhook:nonce:<nonce>` -> payloadHash).
  - Rate limiter coordenado para Bling API v3 (`<= 2.5 req/s`, abaixo do teto de `3 req/s`).

---

## 5. Estratégia de Saga, Idempotência e Reconciliação

### 5.1 Fluxo de Commit (`POST /api/v1/drafts/:id/approve`)

1. Valida autenticação do operador, `expectedVersion` (409 em caso de conflito) e ausência de `validationIssues` bloqueantes.
2. Verifica se OAuth Bling está conectado e token válido (renova sob lock se expirando em < 120s).
3. Adquire lock distribuído `lock:op:commit:<operationId>` e transiciona `DRAFT_READY/NEEDS_REVIEW -> APPROVED -> COMMITTING`.
4. **Pre-flight SKU check**: consulta `GET /produtos?codigos[]=<skus>` no Bling para garantir que nenhum SKU (pai ou filho) foi criado manualmente enquanto o rascunho aguardava revisão. Se houver colisão, aborta com erro claro e devolve para revisão.
5. **Criação de Produto (`POST /produtos`)**:
   - Produto simples (`formato: "S"`): cria produto simples.
   - Produto com variações (`formato: "V"`): envia produto pai + array `variacoes[]` (cada variação com `formato: "S"`, `variacao: { nome, ordem, produtoPai: { cloneInfo } }`, sem `variacao.atributos` depreciado).
   - Como o `201` de `POST /produtos` retorna apenas `variations.saved[].id` (sem `codigo`), quando `formato === "V"` o backend executa imediatamente `GET /produtos/variacoes/{parentId}` para obter o mapeamento autoritativo `variationId <-> codigo (SKU)` antes de lançar estoque.
   - Persiste imediatamente `blingParentProductId` e todos os `variations[].blingProductId` no SQLite antes de avançar para `PRODUCTS_CREATED`.
   - **Em caso de timeout/erro 5xx no `POST /produtos`**: NUNCA reenvia cegamente! Executa busca por `GET /produtos?codigos[]=<parentSku>&criterio=5` para descobrir se o Bling já criou o produto antes da queda de conexão; se existir, reconcilia IDs (incluindo `GET /produtos/variacoes/{parentId}`) e segue; senão marca `FAILED` ou `NEEDS_MANUAL_INTERVENTION`.
6. **Sincronização de Estoque (`POST /estoques`)**:
   - Transiciona `PRODUCTS_CREATED -> STOCK_SYNCING`.
   - Resolve o depósito ativo (configurado no rascunho -> `BLING_DEFAULT_DEPOSIT_ID` -> depósito padrão via `GET /depositos?situacao=1`).
   - Para cada SKU alvo com `quantity > 0` cujo `stockStatus` ainda não é `POSTED`/`VERIFIED`:
     - Envia `POST /estoques` com `operacao: "B"` (**Balanço**, define saldo absoluto com segurança para SKUs recém-criados, evitando duplicação de entrada em retries) com `preco`, `custo` e `observacoes` contendo `operationId` e `correlationId`.
     - Persiste `stockMovementId` e `stockStatus = "POSTED"` individualmente no SQLite após cada resposta bem-sucedida.
   - Nota: no Bling v3, `PUT /estoques/{idEstoque}` **não** altera `quantidade` nem `operacao`, e `DELETE /estoques/{idEstoque}` não existe. Em caso de retry incerto, o backend sempre consulta `GET /estoques/saldos/{idDeposito}` antes de decidir novo lançamento `'B'`.
   - Se alguma variação falhar após retries transitórios, preserva os sucessos parciais e move para `PARTIAL_SUCCESS` (jamais recria o produto!).
7. **Verificação Pós-Criação (`GET /estoques/saldos/{idDeposito}`)**:
   - Transiciona `STOCK_SYNCING -> STOCK_VERIFYING`.
   - Consulta saldo real no Bling para todos os `blingProductId` que tiveram estoque lançado.
   - Compara saldo físico/virtual obtido com `quantity` esperada:
     - Todos conferem -> `stockStatus = "VERIFIED"`, operação -> `COMPLETED`, libera reservas temporárias de SKU e invalida cache de catálogo.
     - Divergência detectada -> marca item `MISMATCH`, operação -> `NEEDS_MANUAL_INTERVENTION` com detalhe exato do saldo esperado vs. encontrado.

### 5.2 Tratamento Seguro de Retries do n8n

Quando o n8n reenvia uma requisição após timeout de rede, ele reutiliza o mesmo `X-Webhook-Nonce`, `X-Webhook-Timestamp`, `X-Webhook-Signature` e `Idempotency-Key`:
- O backend armazena `webhook:nonce:<nonce> = sha256(rawBody)` com TTL igual à janela de tolerância (`INGEST_HMAC_TOLERANCE_SECONDS`).
- Se o mesmo `nonce` chegar com **payload diferente**, rejeita com `401 REPLAY_DETECTED`.
- Se o mesmo `nonce` chegar com **exatamente o mesmo hash de payload e assinatura válida**, permite prosseguir para a camada de idempotência (`idempotencyKey`), que retorna `200 { deduplicated: true, operationId, draftId, state }` sem duplicar rascunhos.

---

## 6. Modelo de Segurança

- **n8n -> Backend**: HMAC-SHA256 sobre `${timestamp}.${nonce}.${rawBody}` validado com `crypto.timingSafeEqual`, tolerância de relógio (`<= 300s`) e proteção anti-replay.
- **Allowlist de Origem**: filtro de `fromMe=true`, grupos (`@g.us`), `status@broadcast`, instância Evolution e remetentes autorizados tanto no n8n quanto no backend (defesa em profundidade).
- **Painel Operacional**: autenticação obrigatória por sessão assinada em cookie `HttpOnly; SameSite=Lax` (e `Secure` em produção HTTPS) com senha verificada via `crypto.scrypt` em tempo constante.
- **Tokens Bling OAuth2**: cifrados em repouso com AES-256-GCM (`ENCRYPTION_KEY`), `state` OAuth aleatório com TTL de 10 minutos armazenado no Redis/SQLite para proteção CSRF, nunca expostos em respostas HTTP ou logs.
- **Sanitização de Logs**: redação automática em `pino` para `authorization`, `cookie`, `access_token`, `refresh_token`, `client_secret`, `x-webhook-signature`.
- **Headers & Limites**: `@fastify/helmet`, CORS restrito a `WEB_ORIGIN`, `@fastify/rate-limit` e limites de tamanho de payload JSON.

---

## 7. Plano de Execução por Fases

1. **Fase 1 — Contratos e Scaffold (Concluída pelo Arquiteto)**: monorepo, `@byjoyce/shared`, documentação arquitetural/OpenAPI/Bling, workflow n8n e Docker Compose.
2. **Fase 2 — Integração Bling API v3 (`apps/backend/src/bling/`)**: cliente HTTP com rate-limiter, gerenciador OAuth2 cifrado + lock de refresh, listagem/criação de produtos e variações, depósitos, lançamentos e verificação de saldos, testes unitários com mocks fiéis à OpenAPI v3.
3. **Fase 3 — Backend Core (`apps/backend/src/`)**: servidor Fastify, SQLite WAL + migrations, Redis locks/cache, segurança HMAC/sessão, parser determinístico + fallback LLM + validador, gerador sequencial de SKU, orquestrador Saga + reconciliação, rotas REST e testes de integração.
4. **Fase 4 — Painel Web (`apps/web/src/`)**: login operacional, dashboard de status Bling OAuth, fila de rascunhos com filtros, editor completo (produto pai, variações, SKUs, estoque, validações), visualização de histórico de auditoria e fluxo seguro de aprovação/reconciliação.
5. **Fase 5 — Verificação End-to-End & Hardening**: build completo do monorepo, execução de toda a suíte de testes automatizados, simulação ponta a ponta (ingestão assinada -> edição -> aprovação -> Bling mockado -> verificação de estoque -> reconciliação de falhas).
