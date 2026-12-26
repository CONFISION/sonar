/** provider 层错误：带分类与 HTTP 状态码；消息里的密钥一律脱敏。 */
export type ProviderErrorKind = "http" | "network" | "stream" | "protocol";

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status?: number;

  constructor(kind: ProviderErrorKind, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderError";
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
  }
}

/** 把文本里出现的密钥替换成 `***`（错误消息与响应摘要绝不泄露 key）。 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret.length === 0) return text;
  return text.split(secret).join("***");
}
