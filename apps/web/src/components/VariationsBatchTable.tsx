import { Grid, Layers, Plus, Trash2, Wand2 } from 'lucide-react';
import { useState } from 'react';
import {
  formatBlingVariationPreview,
  type EditableDraftForm,
  type EditableVariation,
} from '../lib/validation';

interface VariationsBatchTableProps {
  form: EditableDraftForm;
  isEditable: boolean;
  duplicateSkus: Set<string>;
  fieldErrors: Map<string, string>;
  onUpdateForm: (updater: (prev: EditableDraftForm) => EditableDraftForm) => void;
}

function buildNewEditableVariation(params: {
  parent: EditableDraftForm;
  sku: string;
  skuSuffix: string;
  attributeName: string;
  attributeValue: string;
  attributes: Record<string, string>;
  order: number;
  quantity: string;
}): EditableVariation {
  return {
    localKey: `new-${crypto.randomUUID()}`,
    sku: params.sku,
    skuSuffix: params.skuSuffix,
    skuOrigin: 'OPERATOR_OVERRIDE',
    attributeName: params.attributeName,
    attributeValue: params.attributeValue,
    attributes: params.attributes,
    order: params.order,
    quantity: params.quantity,
    price: params.parent.price,
    costPrice: params.parent.costPrice,
    netWeightKg: params.parent.netWeightKg,
    grossWeightKg: params.parent.grossWeightKg,
    gtin: '',
    cloneParentInfo: true,
    inheritedFields: ['price', 'costPrice', 'netWeightKg', 'grossWeightKg'],
    overriddenFields: [],
    pendingFields: [],
    restoreInheritedFields: [],
  };
}

function suggestVariationSku(
  parentSku: string,
  existingSkus: string[],
  suffixSeed: string,
): { sku: string; skuSuffix: string } {
  const base = parentSku.trim() || 'PRD-001';
  const cleanSeed = suffixSeed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s\-_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
  const existingSet = new Set(existingSkus.map((s) => s.trim().toUpperCase()));
  let suffix = cleanSeed || 'VAR';
  let candidate = `${base} ${suffix}`.trim();
  let idx = 2;
  while (existingSet.has(candidate.toUpperCase())) {
    suffix = `${cleanSeed || 'VAR'}-${idx}`;
    candidate = `${base} ${suffix}`.trim();
    idx += 1;
  }
  return { sku: candidate, skuSuffix: suffix };
}

export function VariationsBatchTable({
  form,
  isEditable,
  duplicateSkus,
  fieldErrors,
  onUpdateForm,
}: VariationsBatchTableProps) {
  const [bulkMode, setBulkMode] = useState<'none' | 'apply' | 'matrix'>('none');

  const [bulkPrice, setBulkPrice] = useState('');
  const [bulkCost, setBulkCost] = useState('');
  const [bulkQty, setBulkQty] = useState('');

  const [matrixColors, setMatrixColors] = useState('DOURADO, PRATA');
  const [matrixSizes, setMatrixSizes] = useState('16, 17, 18, 19, 20');
  const [matrixDefaultQty, setMatrixDefaultQty] = useState('0');

  const updateVariation = (
    localKey: string,
    updater: (v: EditableVariation) => EditableVariation,
  ) => {
    onUpdateForm((prev) => ({
      ...prev,
      variations: prev.variations.map((v) => (v.localKey === localKey ? updater(v) : v)),
    }));
  };

  const handleAddSingle = () => {
    onUpdateForm((prev) => {
      const nextNum = prev.variations.length + 1;
      const { sku, skuSuffix } = suggestVariationSku(
        prev.sku,
        prev.variations.map((v) => v.sku),
        `V${nextNum}`,
      );
      const nextVar = buildNewEditableVariation({
        parent: prev,
        sku,
        skuSuffix,
        attributeName: 'COR',
        attributeValue: '',
        attributes: { COR: '' },
        order: nextNum,
        quantity: '0',
      });
      return {
        ...prev,
        productFormat: 'V',
        quantity: '0',
        variations: [...prev.variations, nextVar],
      };
    });
  };

  const handleApplyBulk = () => {
    onUpdateForm((prev) => ({
      ...prev,
      variations: prev.variations.map((v) => ({
        ...v,
        price: bulkPrice.trim() !== '' ? bulkPrice.trim() : v.price,
        costPrice: bulkCost.trim() !== '' ? bulkCost.trim() : v.costPrice,
        quantity: bulkQty.trim() !== '' ? bulkQty.trim() : v.quantity,
      })),
    }));
    setBulkMode('none');
  };

  const handleGenerateMatrix = () => {
    const colors = matrixColors
      .split(/[,;\n]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const sizes = matrixSizes
      .split(/[,;\n]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    if (colors.length === 0 && sizes.length === 0) return;

    onUpdateForm((prev) => {
      const existingSkus = prev.variations.map((v) => v.sku);
      const newVars: EditableVariation[] = [];
      const qty = matrixDefaultQty.trim() || '0';
      let order = prev.variations.length + 1;

      const pushCombo = (
        attributeName: string,
        attributeValue: string,
        attributes: Record<string, string>,
        seed: string,
      ) => {
        const { sku, skuSuffix } = suggestVariationSku(
          prev.sku,
          [...existingSkus, ...newVars.map((n) => n.sku)],
          seed,
        );
        newVars.push(
          buildNewEditableVariation({
            parent: prev,
            sku,
            skuSuffix,
            attributeName,
            attributeValue,
            attributes,
            order: order++,
            quantity: qty,
          }),
        );
      };

      if (colors.length > 0 && sizes.length > 0) {
        for (const cor of colors) {
          for (const tam of sizes) {
            pushCombo('COR/TAMANHO', `${cor} ${tam}`, { COR: cor, TAMANHO: tam }, `${cor} ${tam}`);
          }
        }
      } else if (colors.length > 0) {
        for (const cor of colors) {
          pushCombo('COR', cor, { COR: cor }, cor);
        }
      } else {
        for (const tam of sizes) {
          pushCombo('TAMANHO', tam, { TAMANHO: tam }, tam);
        }
      }

      return {
        ...prev,
        productFormat: 'V',
        quantity: '0',
        variations: [...prev.variations, ...newVars],
      };
    });

    setBulkMode('none');
  };

  return (
    <section
      className="card"
      aria-label="Variações"
      style={{ borderLeft: '3px solid var(--accent-approve)' }}
    >
      <div className="card-header" style={{ padding: '12px 18px' }}>
        <h2 className="card-title" style={{ fontSize: 14 }}>
          <Layers size={15} />
          Variações ({form.variations.length})
        </h2>
        <div className="action-group" style={{ gap: 6 }}>
          <button
            type="button"
            className={`btn btn-xs ${bulkMode === 'apply' ? 'btn-primary' : ''}`}
            disabled={!isEditable || form.variations.length === 0}
            onClick={() => setBulkMode((m) => (m === 'apply' ? 'none' : 'apply'))}
          >
            <Wand2 size={12} />
            Aplicar em lote
          </button>
          <button
            type="button"
            className={`btn btn-xs ${bulkMode === 'matrix' ? 'btn-primary' : ''}`}
            disabled={!isEditable}
            onClick={() => setBulkMode((m) => (m === 'matrix' ? 'none' : 'matrix'))}
          >
            <Grid size={12} />
            Gerar matriz
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!isEditable}
            onClick={handleAddSingle}
          >
            <Plus size={12} />
            Adicionar
          </button>
        </div>
      </div>

      {bulkMode === 'apply' && (
        <div className="batch-panel">
          <div className="field-group" style={{ width: 120 }}>
            <label className="field-label">Venda (R$)</label>
            <input
              type="number"
              step="0.01"
              placeholder="Manter"
              className="input input-sm tabular"
              value={bulkPrice}
              onChange={(e) => setBulkPrice(e.target.value)}
            />
          </div>
          <div className="field-group" style={{ width: 120 }}>
            <label className="field-label">Custo (R$)</label>
            <input
              type="number"
              step="0.01"
              placeholder="Manter"
              className="input input-sm tabular"
              value={bulkCost}
              onChange={(e) => setBulkCost(e.target.value)}
            />
          </div>
          <div className="field-group" style={{ width: 110 }}>
            <label className="field-label">Estoque</label>
            <input
              type="number"
              step="1"
              min="0"
              placeholder="Manter"
              className="input input-sm tabular"
              value={bulkQty}
              onChange={(e) => setBulkQty(e.target.value)}
            />
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={handleApplyBulk}>
            Aplicar em {form.variations.length} variações
          </button>
        </div>
      )}

      {bulkMode === 'matrix' && (
        <div className="batch-panel">
          <div className="field-group" style={{ flex: '1 1 180px' }}>
            <label className="field-label">Cores (separadas por vírgula)</label>
            <input
              type="text"
              className="input input-sm"
              value={matrixColors}
              onChange={(e) => setMatrixColors(e.target.value)}
            />
          </div>
          <div className="field-group" style={{ flex: '1 1 180px' }}>
            <label className="field-label">Tamanhos / Números</label>
            <input
              type="text"
              className="input input-sm"
              value={matrixSizes}
              onChange={(e) => setMatrixSizes(e.target.value)}
            />
          </div>
          <div className="field-group" style={{ width: 95 }}>
            <label className="field-label">Qtd inicial</label>
            <input
              type="number"
              min="0"
              className="input input-sm tabular"
              value={matrixDefaultQty}
              onChange={(e) => setMatrixDefaultQty(e.target.value)}
            />
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={handleGenerateMatrix}>
            Gerar combinações
          </button>
        </div>
      )}

      {form.variations.length === 0 ? (
        <div className="empty-state" style={{ padding: '28px 20px' }}>
          <p style={{ margin: 0, fontSize: 13 }}>
            Nenhuma variação. Use <strong>Gerar matriz</strong> para criar várias de uma vez ou mantenha o formato Simples (S).
          </p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th style={{ minWidth: 185 }}>SKU</th>
                <th style={{ minWidth: 220 }}>Atributos</th>
                <th style={{ minWidth: 110 }}>Venda (R$)</th>
                <th style={{ minWidth: 110 }}>Custo (R$)</th>
                <th style={{ minWidth: 95 }}>Estoque</th>
                {isEditable && <th style={{ width: 42 }} />}
              </tr>
            </thead>
            <tbody>
              {form.variations.map((v, idx) => {
                const skuDup = duplicateSkus.has(v.sku.trim().toUpperCase());
                const skuErr = fieldErrors.get(`variations.${idx}.sku`);
                const attrEntries = Object.entries(v.attributes);

                return (
                  <tr key={v.localKey}>
                    <td>
                      <input
                        type="text"
                        className={`input input-sm mono ${skuDup || skuErr ? 'has-error' : ''}`}
                        value={v.sku}
                        disabled={!isEditable}
                        onChange={(e) =>
                          updateVariation(v.localKey, (cur) => ({ ...cur, sku: e.target.value }))
                        }
                      />
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {attrEntries.map(([attrKey, attrVal]) => (
                          <input
                            key={attrKey}
                            type="text"
                            className="input input-sm"
                            style={{ flex: '1 1 85px', minWidth: 75 }}
                            placeholder={attrKey}
                            title={attrKey}
                            value={attrVal}
                            disabled={!isEditable}
                            onChange={(e) =>
                              updateVariation(v.localKey, (cur) => {
                                const nextAttrs = { ...cur.attributes, [attrKey]: e.target.value };
                                return {
                                  ...cur,
                                  attributes: nextAttrs,
                                  attributeValue:
                                    attrEntries.length === 1
                                      ? e.target.value
                                      : Object.values(nextAttrs).join(' '),
                                };
                              })
                            }
                          />
                        ))}
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 3 }}>
                        {formatBlingVariationPreview(v.attributeName, v.attributeValue, v.attributes)}
                      </div>
                    </td>
                    <td>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        className={`input input-sm tabular ${fieldErrors.has(`variations.${idx}.price`) ? 'has-error' : ''}`}
                        value={v.price}
                        disabled={!isEditable}
                        onChange={(e) =>
                          updateVariation(v.localKey, (cur) => ({ ...cur, price: e.target.value }))
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        className="input input-sm tabular"
                        value={v.costPrice}
                        disabled={!isEditable}
                        onChange={(e) =>
                          updateVariation(v.localKey, (cur) => ({
                            ...cur,
                            costPrice: e.target.value,
                          }))
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        step="1"
                        min="0"
                        className={`input input-sm tabular ${fieldErrors.has(`variations.${idx}.quantity`) ? 'has-error' : ''}`}
                        value={v.quantity}
                        disabled={!isEditable}
                        onChange={(e) =>
                          updateVariation(v.localKey, (cur) => ({
                            ...cur,
                            quantity: e.target.value,
                          }))
                        }
                      />
                    </td>
                    {isEditable && (
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() =>
                            onUpdateForm((prev) => {
                              const remaining = prev.variations.filter(
                                (item) => item.localKey !== v.localKey,
                              );
                              return {
                                ...prev,
                                productFormat: remaining.length > 0 ? 'V' : 'S',
                                variations: remaining,
                              };
                            })
                          }
                          aria-label={`Remover variação ${v.sku}`}
                        >
                          <Trash2 size={13} color="var(--status-danger-ink)" />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
