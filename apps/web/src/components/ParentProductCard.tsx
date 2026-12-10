import { DEFAULT_BYJOYCE_DOMAIN_CONFIG, type ProductDraft } from '@byjoyce/shared';
import { ChevronDown, ChevronUp, Package, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { FISCAL_ORIGIN_OPTIONS } from '../lib/format';
import { parseDecimalInput, parseIntegerInput, type EditableDraftForm } from '../lib/validation';

interface ParentProductCardProps {
  draft: ProductDraft;
  form: EditableDraftForm;
  isEditable: boolean;
  recalculating: boolean;
  fieldErrors: Map<string, string>;
  aggregatedVariationStock: number;
  onUpdateForm: (updater: (prev: EditableDraftForm) => EditableDraftForm) => void;
  onRecalculateSku: () => void;
}

export function ParentProductCard({
  draft,
  form,
  isEditable,
  recalculating,
  fieldErrors,
  aggregatedVariationStock,
  onUpdateForm,
  onRecalculateSku,
}: ParentProductCardProps) {
  const [fiscalOpen, setFiscalOpen] = useState(
    () => !draft.ncm || draft.origin === null || draft.origin === undefined,
  );

  const parentStockValue =
    form.productFormat === 'V' ? aggregatedVariationStock : parseIntegerInput(form.quantity) || 0;

  return (
    <section className="card" aria-label="Produto-Pai">
      <div className="card-header" style={{ padding: '12px 18px' }}>
        <h2 className="card-title" style={{ fontSize: 14 }}>
          <Package size={15} />
          Produto-Pai
        </h2>
        <button
          type="button"
          className="btn btn-xs"
          onClick={onRecalculateSku}
          disabled={!isEditable || recalculating}
        >
          <RefreshCw size={12} className={recalculating ? 'spin' : undefined} />
          {recalculating ? 'Recalculando…' : 'Recalcular SKU'}
        </button>
      </div>

      <div className="card-body" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="form-grid" style={{ gap: '12px 14px' }}>
          <div className="field-group col-6">
            <div className="field-label-row">
              <label htmlFor="parent-name" className="field-label">
                Nome *
              </label>
              <span className="field-hint tabular">{form.name.length}/120</span>
            </div>
            <input
              id="parent-name"
              type="text"
              maxLength={120}
              className={`input ${fieldErrors.has('name') ? 'has-error' : ''}`}
              value={form.name}
              disabled={!isEditable}
              onChange={(e) => onUpdateForm((p) => ({ ...p, name: e.target.value }))}
            />
            {fieldErrors.get('name') && (
              <span className="field-error">{fieldErrors.get('name')}</span>
            )}
          </div>

          <div className="field-group col-3">
            <label htmlFor="parent-sku" className="field-label">
              SKU Pai *
            </label>
            <input
              id="parent-sku"
              type="text"
              className={`input mono ${fieldErrors.has('sku') ? 'has-error' : ''}`}
              value={form.sku}
              disabled={!isEditable}
              onChange={(e) => onUpdateForm((p) => ({ ...p, sku: e.target.value }))}
            />
            {fieldErrors.get('sku') && (
              <span className="field-error">{fieldErrors.get('sku')}</span>
            )}
          </div>

          <div className="field-group col-3">
            <label htmlFor="parent-format" className="field-label">
              Formato
            </label>
            <select
              id="parent-format"
              className="select"
              value={form.productFormat}
              disabled={!isEditable}
              onChange={(e) => {
                const fmt = e.target.value as 'S' | 'V';
                onUpdateForm((p) => ({
                  ...p,
                  productFormat: fmt,
                  quantity: fmt === 'V' ? '0' : p.quantity,
                }));
              }}
            >
              <option value="S">Simples (S)</option>
              <option value="V">Com variações (V)</option>
            </select>
          </div>

          <div className="field-group col-3">
            <label htmlFor="parent-price" className="field-label">
              Venda (R$) *
            </label>
            <input
              id="parent-price"
              type="number"
              step="0.01"
              min="0"
              className={`input tabular ${fieldErrors.has('price') ? 'has-error' : ''}`}
              value={form.price}
              disabled={!isEditable}
              onChange={(e) => onUpdateForm((p) => ({ ...p, price: e.target.value }))}
            />
            {fieldErrors.get('price') && (
              <span className="field-error">{fieldErrors.get('price')}</span>
            )}
          </div>

          <div className="field-group col-3">
            <label htmlFor="parent-cost" className="field-label">
              Custo (R$)
            </label>
            <input
              id="parent-cost"
              type="number"
              step="0.01"
              min="0"
              className={`input tabular ${fieldErrors.has('costPrice') ? 'has-error' : ''}`}
              value={form.costPrice}
              disabled={!isEditable}
              onChange={(e) => onUpdateForm((p) => ({ ...p, costPrice: e.target.value }))}
            />
            {fieldErrors.get('costPrice') && (
              <span className="field-error">{fieldErrors.get('costPrice')}</span>
            )}
          </div>

          <div className="field-group col-2">
            <label htmlFor="parent-qty" className="field-label">
              {form.productFormat === 'V' ? 'Estoque total' : 'Estoque *'}
            </label>
            {form.productFormat === 'V' ? (
              <input
                id="parent-qty"
                type="text"
                readOnly
                className="input tabular"
                style={{ background: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
                value={String(parentStockValue)}
                title="Soma das variações (o Bling controla saldo por variação)"
              />
            ) : (
              <input
                id="parent-qty"
                type="number"
                step="1"
                min="0"
                className={`input tabular ${fieldErrors.has('quantity') ? 'has-error' : ''}`}
                value={form.quantity}
                disabled={!isEditable}
                onChange={(e) => onUpdateForm((p) => ({ ...p, quantity: e.target.value }))}
              />
            )}
            {fieldErrors.get('quantity') && (
              <span className="field-error">{fieldErrors.get('quantity')}</span>
            )}
          </div>

          <div className="field-group col-2">
            <label htmlFor="parent-unit" className="field-label">
              Unidade
            </label>
            <input
              id="parent-unit"
              type="text"
              maxLength={6}
              className="input"
              value={form.unit}
              disabled={!isEditable}
              onChange={(e) => onUpdateForm((p) => ({ ...p, unit: e.target.value.toUpperCase() }))}
            />
          </div>

          <div className="field-group col-2">
            <label htmlFor="parent-brand" className="field-label">
              Marca
            </label>
            <input
              id="parent-brand"
              type="text"
              className="input"
              value={form.brand}
              disabled={!isEditable}
              onChange={(e) => onUpdateForm((p) => ({ ...p, brand: e.target.value }))}
            />
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setFiscalOpen((v) => !v)}
            style={{ padding: '3px 6px' }}
          >
            {fiscalOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            Fiscal &amp; Logística (NCM {form.ncm || '—'} · Peso {form.netWeightKg || '—'} kg)
          </button>

          {fiscalOpen && (
            <div className="form-grid" style={{ marginTop: 10, gap: '10px 14px' }}>
              <div className="field-group col-3">
                <label htmlFor="parent-ncm" className="field-label">
                  NCM *
                </label>
                <input
                  id="parent-ncm"
                  type="text"
                  placeholder="7117.90.00"
                  className={`input mono ${fieldErrors.has('ncm') ? 'has-error' : ''}`}
                  value={form.ncm}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, ncm: e.target.value }))}
                />
                {fieldErrors.get('ncm') && (
                  <span className="field-error">{fieldErrors.get('ncm')}</span>
                )}
              </div>

              <div className="field-group col-3">
                <label htmlFor="parent-cest" className="field-label">
                  CEST
                </label>
                <input
                  id="parent-cest"
                  type="text"
                  placeholder="28.058.00"
                  className="input mono"
                  value={form.cest}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, cest: e.target.value }))}
                />
              </div>

              <div className="field-group col-6">
                <label htmlFor="parent-origin" className="field-label">
                  Origem Fiscal *
                </label>
                <select
                  id="parent-origin"
                  className={`select ${fieldErrors.has('origin') ? 'has-error' : ''}`}
                  value={form.origin}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, origin: e.target.value }))}
                >
                  <option value="">Selecione…</option>
                  {FISCAL_ORIGIN_OPTIONS.map((opt) => (
                    <option key={opt.value} value={String(opt.value)}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                {fieldErrors.get('origin') && (
                  <span className="field-error">{fieldErrors.get('origin')}</span>
                )}
              </div>

              <div className="field-group col-3">
                <label htmlFor="parent-net-weight" className="field-label">
                  Peso Líq. (kg)
                </label>
                <input
                  id="parent-net-weight"
                  type="number"
                  step="0.001"
                  min="0"
                  className="input tabular"
                  value={form.netWeightKg}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, netWeightKg: e.target.value }))}
                />
              </div>

              <div className="field-group col-3">
                <label htmlFor="parent-gross-weight" className="field-label">
                  Peso Bruto (kg)
                </label>
                <input
                  id="parent-gross-weight"
                  type="number"
                  step="0.001"
                  min="0"
                  className="input tabular"
                  value={form.grossWeightKg}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, grossWeightKg: e.target.value }))}
                />
              </div>

              <div className="field-group col-2">
                <label htmlFor="parent-width" className="field-label">
                  Larg. (cm)
                </label>
                <input
                  id="parent-width"
                  type="number"
                  step="0.1"
                  min="0.1"
                  className="input tabular"
                  value={form.widthCm}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, widthCm: e.target.value }))}
                />
              </div>

              <div className="field-group col-2">
                <label htmlFor="parent-height" className="field-label">
                  Alt. (cm)
                </label>
                <input
                  id="parent-height"
                  type="number"
                  step="0.1"
                  min="0.1"
                  className="input tabular"
                  value={form.heightCm}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, heightCm: e.target.value }))}
                />
              </div>

              <div className="field-group col-2">
                <label htmlFor="parent-depth" className="field-label">
                  Prof. (cm)
                </label>
                <input
                  id="parent-depth"
                  type="number"
                  step="0.1"
                  min="0.1"
                  className="input tabular"
                  value={form.depthCm}
                  disabled={!isEditable}
                  onChange={(e) => onUpdateForm((p) => ({ ...p, depthCm: e.target.value }))}
                />
              </div>

              <div className="col-12" style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  disabled={!isEditable}
                  onClick={() =>
                    onUpdateForm((p) => ({
                      ...p,
                      ncm: DEFAULT_BYJOYCE_DOMAIN_CONFIG.ncm,
                      cest: DEFAULT_BYJOYCE_DOMAIN_CONFIG.cest,
                      origin: String(DEFAULT_BYJOYCE_DOMAIN_CONFIG.origin),
                      netWeightKg: String(
                        parseDecimalInput(p.netWeightKg) ??
                          DEFAULT_BYJOYCE_DOMAIN_CONFIG.defaultWeightKg,
                      ),
                      grossWeightKg: String(
                        parseDecimalInput(p.grossWeightKg) ??
                          DEFAULT_BYJOYCE_DOMAIN_CONFIG.defaultWeightKg,
                      ),
                      widthCm: String(DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm.width),
                      heightCm: String(DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm.height),
                      depthCm: String(DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm.depth),
                    }))
                  }
                >
                  Restaurar padrão da loja
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
