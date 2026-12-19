import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  WebAuthnError,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { api, ApiError } from "../api/client";

/** Passkeys work in this browser (and the page is on HTTPS or localhost). */
export const passkeysSupported = () => browserSupportsWebAuthn() && window.isSecureContext;

/** The browser's prompt was closed, timed out or refused: not an error worth a red message. */
export const isCancelled = (e: unknown) => e instanceof ApiError && e.code === "passkey_cancelled";

function wrap(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const name = e instanceof WebAuthnError ? e.code : e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "ERROR_CEREMONY_ABORTED" || name === "AbortError") {
    throw new ApiError(0, "passkey_cancelled", "The passkey prompt was closed");
  }
  if (name === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" || name === "InvalidStateError") {
    throw new ApiError(0, "exists", "This device already has a passkey for the panel");
  }
  throw new ApiError(0, "passkey_failed", e instanceof Error ? e.message : "Passkey failed");
}

/** Options from the panel → fingerprint / Face ID / PIN on the device → the signed response back. */
export async function signWithPasskey<T>(optionsPath: string, verifyPath: string): Promise<T> {
  const options = await api<PublicKeyCredentialRequestOptionsJSON>(optionsPath, { method: "POST", body: {} });
  const response = await startAuthentication({ optionsJSON: options }).catch(wrap);
  return api<T>(verifyPath, { method: "POST", body: response });
}

export async function createPasskey<T>(name: string): Promise<T> {
  const options = await api<PublicKeyCredentialCreationOptionsJSON>("/auth/passkeys/options", {
    method: "POST",
    body: {},
  });
  const response = await startRegistration({ optionsJSON: options }).catch(wrap);
  return api<T>("/auth/passkeys", { method: "POST", body: { name, response } });
}

/** A readable default name for the passkey about to be created on this device. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? "iPhone/iPad"
    : /Mac/.test(ua)
      ? "Mac"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "Device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "";
  return browser ? `${os} · ${browser}` : os;
}
