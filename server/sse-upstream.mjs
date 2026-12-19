export function parseTimeoutMs(raw, fallbackMs) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallbackMs;
  return Math.floor(parsed);
}

export function cancelResponseBody(response) {
  if (response?.body && !response.body.locked) {
    response.body.cancel().catch(() => {});
  }
}

export async function writeWithBackpressure(res, chunk, signal = null) {
  if (!chunk || !chunk.length || res.writableEnded || res.destroyed || signal?.aborted) {
    return false;
  }
  const canContinue = res.write(chunk);
  if (canContinue) return true;
  if (res.writableEnded || res.destroyed || signal?.aborted) return false;

  return new Promise(resolve => {
    const finish = ok => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const onError = () => finish(false);
    const onAbort = () => finish(false);

    res.on("drain", onDrain);
    res.on("close", onClose);
    res.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function bindClientLifecycle(req, res, { onDisconnect, onTimeout = onDisconnect, ignoreCloseWhenEnded = false } = {}) {
  const handleAbort = () => {
    onDisconnect?.();
  };
  const handleClose = () => {
    if (!ignoreCloseWhenEnded || !res.writableEnded) {
      onDisconnect?.();
    }
  };
  const handleTimeout = () => {
    onTimeout?.();
  };

  req.on("aborted", handleAbort);
  res.on("close", handleClose);
  req.on("timeout", handleTimeout);
  res.on("timeout", handleTimeout);

  return () => {
    req.off("aborted", handleAbort);
    res.off("close", handleClose);
    req.off("timeout", handleTimeout);
    res.off("timeout", handleTimeout);
  };
}

export async function fetchWithConnectTimeout(fetchImpl, url, init = {}, { signal = null, connectTimeoutMs = 0 } = {}) {
  if (!(connectTimeoutMs > 0)) {
    return fetchImpl(url, signal ? { ...init, signal } : init);
  }

  const connectAbort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    connectAbort.abort(new DOMException("Upstream SSE connection timed out", "TimeoutError"));
  }, connectTimeoutMs);

  const fetchSignal = signal ? AbortSignal.any([signal, connectAbort.signal]) : connectAbort.signal;
  try {
    return await fetchImpl(url, { ...init, signal: fetchSignal });
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error("Upstream SSE connection timed out");
      timeoutError.name = "TimeoutError";
      timeoutError.code = "SSE_CONNECT_TIMEOUT";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function readStreamWithIdleTimeout(
  body,
  {
    idleTimeoutMs = 0,
    signal = null,
    shouldStop = null,
    onChunk,
    onDone = null,
    onTimeout = null
  } = {}
) {
  const reader = body.getReader();
  let streamDone = false;
  let timedOut = false;
  let timer = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  try {
    while (true) {
      if (signal?.aborted || shouldStop?.()) break;

      const readPromise = reader.read();
      let result;
      if (idleTimeoutMs > 0) {
        result = await new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            onTimeout?.();
            resolve({ done: false, value: undefined, timedOut: true });
          }, idleTimeoutMs);
          readPromise.then(
            value => {
              clearTimer();
              resolve(value);
            },
            error => {
              clearTimer();
              reject(error);
            }
          );
        });
        if (result?.timedOut) {
          readPromise.catch(() => {});
          break;
        }
      } else {
        result = await readPromise;
      }

      if (result.done) {
        streamDone = true;
        break;
      }
      if (signal?.aborted || shouldStop?.()) break;
      await onChunk?.(result.value);
    }

    if (streamDone && !signal?.aborted && !shouldStop?.()) {
      await onDone?.();
    }

    return { done: streamDone, timedOut };
  } finally {
    clearTimer();
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
