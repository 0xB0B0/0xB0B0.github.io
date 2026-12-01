import type { IncomingHttpHeaders } from 'node:http';
import {
  SkillRequestSignatureVerifier,
  TimestampVerifier,
} from 'ask-sdk-express-adapter';

const signatureVerifier = new SkillRequestSignatureVerifier();
const timestampVerifier = new TimestampVerifier();

export interface AlexaVerificationOptions {
  verifySignature: boolean;
  allowedSkillId?: string;
}

export async function verifyAlexaHttpRequest(
  rawBody: string,
  headers: IncomingHttpHeaders,
  options: AlexaVerificationOptions
): Promise<{ ok: true; envelope: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' };
  }

  if (options.allowedSkillId && options.allowedSkillId.trim()) {
    const context = envelope.context as Record<string, unknown> | undefined;
    const session = envelope.session as Record<string, unknown> | undefined;
    const system = context?.System as Record<string, unknown> | undefined;
    const systemApp = system?.application as Record<string, unknown> | undefined;
    const sessionApp = session?.application as Record<string, unknown> | undefined;
    const appId = String(systemApp?.applicationId ?? sessionApp?.applicationId ?? '');
    if (appId !== options.allowedSkillId.trim()) {
      return { ok: false, status: 403, error: 'Skill applicationId mismatch' };
    }
  }

  if (options.verifySignature) {
    try {
      await signatureVerifier.verify(rawBody, headers);
      await timestampVerifier.verify(rawBody);
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: `Alexa signature/timestamp verification failed: ${(err as Error).message}`,
      };
    }
  }

  return { ok: true, envelope };
}
