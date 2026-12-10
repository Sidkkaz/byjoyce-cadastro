# Bling API v3 — Contratos Verificados

Documento autoritativo baseado na especificação oficial OpenAPI 3.0 do Bling API v3 e na documentação oficial (`developer.bling.com.br`), consolidado em `@byjoyce/shared` (`packages/shared/src/bling.ts`).

---

## 1. URLs Oficiais e OAuth 2.0 + JWT (`enable-jwt: 1`)

- **Base URL da API (ÚNICA permitida)**: `https://api.bling.com.br/Api/v3` (nunca usar endpoints legados `bling.com.br/Api/v3` para chamadas de API).
- **Autorização (redirecionamento do navegador)**:
  `GET https://www.bling.com.br/Api/v3/oauth/authorize?response_type=code&client_id={clientId}&state={csrfState}`
  - `redirect_uri` e `scope` são configurados no cadastro do aplicativo no Bling e ignorados na query string.
  - Callback retorna `?code=...&state=...` ou `?error=access_denied|app_inativo|UNAUTHORIZED_ERROR&error_description=...&state=...`.
  - O parâmetro `state` deve ser aleatório, armazenado com TTL (ex.: 10 min) e validado em tempo constante (proteção CSRF).
- **Regras críticas do `authorization_code`**:
  - Expira em **30 segundos**.
  - **Uso único**: tentar reutilizar um `code` já consumido retorna `VALIDATION_ERROR` e **revoga o acesso do usuário** por segurança.
- **Troca e Renovação de Token**:
  `POST https://api.bling.com.br/Api/v3/oauth/token`
  - Headers obrigatórios:
    - `Content-Type: application/x-www-form-urlencoded`
    - `Accept: 1.0`
    - `Authorization: Basic base64(client_id:client_secret)` (credenciais **nunca** no body)
    - `enable-jwt: 1`
  - Troca de código: `grant_type=authorization_code&code={code}`
  - Renovação: `grant_type=refresh_token&refresh_token={refreshToken}`
  - Resposta `200`:
    ```json
    {
      "access_token": "<jwt 1500-3000 chars>",
      "expires_in": 21600,
      "token_type": "Bearer",
      "scope": "...",
      "refresh_token": "<30-day ttl>"
    }
    ```
- **Revogação**: `POST https://api.bling.com.br/Api/v3/oauth/revoke` (Basic auth, `application/x-www-form-urlencoded` com `token`, `token_type_hint: 'access_token' | 'refresh_token'`).
- **Migração JWT obrigatória**: tokens opacos estão depreciados. O header `enable-jwt: 1` deve ser enviado na troca de código, no refresh **e em todas as requisições autenticadas à API** junto com `Authorization: Bearer {access_token}`. Colunas de banco/buffers devem suportar `>= 4096` caracteres (antes da cifra AES-256-GCM).

---

## 2. Limites de Taxa e Regras de Bloqueio de IP

- **Limites globais da conta**: `3 req/segundo` e `120.000 req/dia` (compartilhados por todos os endpoints da conta).
- **Payload `429 Too Many Requests`**:
  ```json
  {
    "error": {
      "type": "TOO_MANY_REQUESTS",
      "message": "...",
      "description": "...",
      "limit": 3,
      "period": "second"
    }
  }
  ```
- **Bloqueios automáticos de IP**:
  - `300 erros em 10s` -> bloqueio de IP por **10 minutos**.
  - `600 requisições em 10s` -> bloqueio de IP por **10 minutos**.
  - `20 requisições em /oauth/token em 60s` -> bloqueio de IP por **60 minutos**.
  - Violações recorrentes -> bloqueio indefinido.
- **Regras obrigatórias de engenharia**:
  - Rate limiter global no Redis em `<= 2.5 req/s` (margem de segurança abaixo de `3 req/s`).
  - Lock distribuído *single-flight* em `/oauth/token` para impedir tempestades de refresh concorrente.
  - Circuit breaker em rajadas de erro; nunca fazer retry em loop quando `period === "day"`.
  - Filtros de período (`*Inicial` / `*Final`) > 1 ano retornam `400`.

---

## 3. Produtos e Varredura Exaustiva de SKUs

### 3.1 `GET /produtos`
- Query params:
  - `pagina` (int, default `1`), `limite` (int, default `100`)
  - `criterio`: `1` (Últimos incluídos), `2` (Ativos), `3` (Inativos), `4` (Excluídos), **`5` (Todos, inclusive excluídos)**
  - `tipo`: `'T'` (Todos), `'P'` (Produtos), `'S'` (Serviços), `'E'` (Composições), `'PS'` (Simples), `'C'` (Com variações), `'V'` (Variações)
  - `codigos[]` (string[]), `idsProdutos[]` (int[]), `gtins[]` (string[]), `nome`, `idCategoria`, `idLoja`, `filtroSaldoEstoque` (`0|1|2`), `filtroSaldoEstoqueDeposito`
- **Estratégia de varredura de SKU**:
  - Paginar `GET /produtos?pagina=N&limite=100&criterio=5&tipo=T` até `data.length < limite`.
  - Para garantir cobertura total de variações, inspecionar também `tipo=V` (ou `GET /produtos/variacoes/{idProdutoPai}` para pais `formato === 'V'` não indexados).
  - Para checagem pontual de colisão ou reconciliação pós-timeout: `GET /produtos?codigos[]={sku}&criterio=5`.

### 3.2 `GET /produtos/{idProduto}` e `GET /produtos/variacoes/{idProdutoPai}`
- `GET /produtos/variacoes/{idProdutoPai}` retorna o produto pai com `variacoes[]` contendo `id`, `codigo`, `nome`, `preco` e `variacao: { nome, ordem, produtoPai: { id, cloneInfo } }`.

---

## 4. Criação de Produto (`POST /produtos`)

- **Campos obrigatórios na raiz**: `nome` (`maxLength: 120`), `tipo` (`'P'|'S'|'N'`), `situacao` (`'A'|'I'`), `formato` (`'S'|'V'|'E'`).
- **Campos opcionais graváveis na raiz**: `codigo`, `preco`, `descricaoCurta`, `descricaoComplementar`, `unidade`, `pesoLiquido`, `pesoBruto`, `volumes`, `itensPorCaixa`, `gtin`, `gtinEmbalagem`, `tipoProducao` (`'P'|'T'`), `condicao` (`0|1|2`), `freteGratis` (`boolean`), `marca`, `linkExterno`, `observacoes`, `dataValidade` (`YYYY-MM-DD`), `categoria: { id }`, `linhaProduto: { id }`, `actionEstoque` (`'Z'|'T'`).
- **`dimensoes`**: `{ largura?, altura?, profundidade?, unidadeMedida?: 0|1|2 }` (`0`=m, `1`=cm, `2`=mm).
- **`tributacao`**: `{ origem?, ncm?, cest?, spedTipoItem?, ... }`.
- **`estoque` (APENAS METADADOS)**: `{ minimo?, maximo?, crossdocking?, localizacao? }`. `POST /produtos` **nunca** define saldo de estoque (`saldoVirtualTotal` é `readOnly`).
- **`midia`**: `{ video: { url }, imagens: { imagensURL: [{ link }] } }`. Omitir o objeto `midia` inteiramente quando não houver mídia anexada.
- **`fornecedor`**: `readOnly` no `POST /produtos` — não enviar na criação.
- **`variacoes[]`** (quando `formato === 'V'`):
  - Cada item exige `nome` (max 120), `tipo`, `situacao`, `formato: 'S' | 'E'` (**nunca `'V'`**), além de `codigo`, `preco`, etc., e:
    ```json
    "variacao": {
      "nome": "COR:DOURADO",
      "ordem": 1,
      "produtoPai": { "cloneInfo": true }
    }
    ```
  - **Changelog #149**: **NÃO** enviar `variacao.atributos` (removido do payload em produção).
- **Resposta `201 Created`**:
  ```json
  {
    "data": {
      "id": 160001,
      "variations": {
        "saved": [{ "id": 160002 }, { "id": 160003 }]
      },
      "warnings": []
    }
  }
  ```
  - **Ponto crítico**: `variations.saved[]` retorna **apenas `id`** (sem `codigo` nem `variacao.nome`). Após `POST /produtos` com `formato === 'V'`, o backend **deve** chamar `GET /produtos/variacoes/{parentId}` para mapear autoritativamente cada `variationId <-> codigo (SKU)` antes de lançar estoque.
- **`PUT` vs `PATCH /produtos/{idProduto}`**: `PUT` substitui a entidade inteira (campos omitidos são apagados); `PATCH` atualiza apenas os campos enviados.

---

## 5. Depósitos e Estoque

### 5.1 `GET /depositos`
- Query: `pagina` (default `1`), `limite` (default `100`), `descricao?`, `situacao?: 0 | 1` (`1` = Ativo, `0` = Inativo).
- Resposta `200`: `{ data: [{ id, descricao, situacao, padrao, desconsiderarSaldo }] }`.

### 5.2 `POST /estoques`
- Request:
  ```json
  {
    "produto": { "id": 160002, "codigo": "CLR-147 D" },
    "deposito": { "id": 14886872341 },
    "operacao": "B",
    "quantidade": 3,
    "preco": 129.9,
    "custo": 64.0,
    "observacoes": "Byjoyce op=... corr=..."
  }
  ```
- Operações: `'B'` (Balanço — define saldo absoluto), `'E'` (Entrada), `'S'` (Saída).
- Resposta `201`: `{ data: { id: number } }`.
- **Restrição verificada**: `PUT /estoques/{idEstoque}` aceita apenas `{ preco?, precoCusto?, observacoes? }` (`204 No Content`) — **não altera `quantidade` nem `operacao`** — e não existe `DELETE /estoques/{idEstoque}` na API v3.

### 5.3 `GET /estoques/saldos` e `GET /estoques/saldos/{idDeposito}`
- Query: `idsProdutos[]` (**obrigatório**, máximo **100 IDs por requisição** — sempre fatiar em lotes `<= 100`), `codigos[]?`, `filtroSaldoEstoque?: 0|1|2` (omitir para conseguir inspecionar saldos zerados).
- `GET /estoques/saldos/{idDeposito}` retorna saldo escopado ao depósito:
  `{ data: [{ produto: { id, codigo? }, saldoFisicoTotal, saldoVirtualTotal, saldoMultiempresa? }] }`.
- `GET /estoques/saldos` retorna totais + `depositos: [{ id, saldoFisico, saldoVirtual, saldoMultiempresa? }]`.

### 5.4 Estratégia Segura de Lançamento e Verificação
1. Para SKUs recém-criados, usar `operacao: 'B'` (Balanço) — define o saldo absoluto desejado e evita duplicação acidental em cenários de reconciliação.
2. Após lançar os movimentos, consultar `GET /estoques/saldos/{idDeposito}?idsProdutos[]=...` (fatiado em lotes de até 100 IDs).
3. Somente concluir a operação (`COMPLETED`) quando todos os SKUs com estoque esperado confirmarem `saldoFisicoTotal === quantity`.
4. Em qualquer retry incerto de estoque, ler `GET /estoques/saldos/{idDeposito}` **antes** de decidir qualquer novo `POST /estoques`.

---

## 6. Erros e Política de Retry / Reconciliação

| HTTP | Classificação | Ação Obrigatória |
|---|---|---|
| `400` | `VALIDATION` | Terminal — nunca fazer retry cego. Inspecionar `error.fields[]` / `collection[]`. Se indicar SKU duplicado, reconciliar via `GET /produtos?codigos[]=...&criterio=5`. |
| `401` | `AUTH_EXPIRED` | Adquirir lock distribuído *single-flight* -> refresh único com `enable-jwt: 1` -> repetir requisição original 1 vez. Se o refresh falhar (`invalid_grant`, `invalid_client`, `UNAUTHORIZED_ERROR`), marcar conexão como `NEEDS_REAUTH` e abortar. |
| `403` | `FORBIDDEN` | Terminal (`insufficient_scope` / `FORBIDDEN`) — nunca repetir. |
| `404` | `NOT_FOUND` | Terminal — nunca repetir. |
| `409` | `CONFLICT` | Reconciliar estado remoto via `GET /produtos?codigos[]=...&criterio=5` antes de qualquer ação. |
| `429` (`second`) | `RATE_LIMIT_SECOND` | Backoff `>= 1.1s` com jitter aleatório (máx. 3 tentativas). |
| `429` (`day`) | `RATE_LIMIT_DAY` | Fail-fast (`DAILY_QUOTA_EXCEEDED`), nunca fazer spin-retry. |
| `5xx` / timeout | `SERVER_ERROR` / `NETWORK_TIMEOUT` | Retry com backoff exponencial apenas em `GET`. Em `POST /produtos`, **nunca** reenviar sem antes checar `GET /produtos?codigos[]=...&criterio=5`. Em `POST /estoques`, **nunca** reenviar sem antes consultar `GET /estoques/saldos/{idDeposito}`. |
