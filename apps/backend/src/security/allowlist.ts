export interface SenderValidationInput {
  event: string;
  instance: string;
  remoteJid: string;
  fromMe?: boolean;
  allowedInstance?: string;
  allowedSenders: string[];
}

export type SenderValidationResult =
  | { ok: true }
  | { ok: false; code: string; reason: string };

/**
 * Defense-in-depth validation on the backend (even if n8n already filtered).
 * Rejects non-messages.upsert, fromMe, group JIDs (@g.us), status@broadcast,
 * unauthorized Evolution instances, and unauthorized WhatsApp senders.
 */
export function validateIngestSender(input: SenderValidationInput): SenderValidationResult {
  if (input.event !== 'messages.upsert') {
    return {
      ok: false,
      code: 'UNSUPPORTED_EVENT',
      reason: `Evento "${input.event}" não suportado.`,
    };
  }

  if (input.fromMe === true) {
    return {
      ok: false,
      code: 'FROM_ME_REJECTED',
      reason: 'Mensagens enviadas pela própria conta (fromMe=true) são ignoradas.',
    };
  }

  const jid = input.remoteJid.trim();
  if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@broadcast')) {
    return {
      ok: false,
      code: 'GROUP_OR_BROADCAST_REJECTED',
      reason: `Mensagens de grupo ou broadcast ("${jid}") não são autorizadas.`,
    };
  }

  if (input.allowedInstance && input.allowedInstance.trim()) {
    if (input.instance.trim() !== input.allowedInstance.trim()) {
      return {
        ok: false,
        code: 'INSTANCE_NOT_ALLOWED',
        reason: `Instância Evolution "${input.instance}" não autorizada.`,
      };
    }
  }

  if (input.allowedSenders.length > 0) {
    const normalizedJid = jid.toLowerCase();
    const digitsOnly = jid.replace(/\D/g, '');
    const matched = input.allowedSenders.some((allowed) => {
      const normAllowed = allowed.trim().toLowerCase();
      if (!normAllowed) return false;
      if (normAllowed === normalizedJid) return true;
      const allowedDigits = normAllowed.replace(/\D/g, '');
      return allowedDigits.length >= 8 && allowedDigits === digitsOnly;
    });

    if (!matched) {
      return {
        ok: false,
        code: 'SENDER_NOT_ALLOWED',
        reason: `Remetente "${jid}" não está na allowlist autorizada.`,
      };
    }
  }

  return { ok: true };
}
