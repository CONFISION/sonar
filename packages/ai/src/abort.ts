/**
 * 取消（AbortSignal）相关的小工具：provider 与 agent 循环共用。
 *
 * 约定：取消统一抛出 name 为 `AbortError` 的错误；调用方（runTurn / TUI）
 * 以 `isAbortError` 或 `signal.aborted` 识别，不把取消当成普通 provider 错误。
 */

/** 构造一个 AbortError（沿用 signal.reason；没有则新建 DOMException/Error）。 */
export function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  const message = typeof reason === "string" && reason.length > 0 ? reason : "The operation was aborted.";
  if (typeof DOMException === "function") return new DOMException(message, "AbortError");
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** 已取消就立刻抛出 AbortError。 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortError(signal);
}

/** 是否为取消错误（AbortError 或带 ABORT_ERR 错误码）。 */
export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  return (error as { code?: unknown }).code === "ABORT_ERR";
}

/**
 * 让一个 Promise 在 `signal` 取消时立刻以 AbortError 拒绝（不等待原 Promise）。
 *
 * 若原 Promise 在取消之后才拒绝，其拒绝会被吞掉（避免未处理拒绝）。
 * 不传 signal 时原样返回。
 */
export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => {});
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
