import { setTimeout as sleep } from "node:timers/promises";

export async function until(callback, description, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const result = await callback();
      if (result) return result;
    } catch {
      // Windows may still be setting up a subprocess or releasing a file handle.
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

export function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener(
      "error",
      () => reject(new Error("WebView DevTools connection failed.")),
      { once: true },
    );
  });
}

let nextId = 0;
export function webViewCommand(socket, method, params = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      socket.removeEventListener("message", listener);
      reject(new Error("WebView command did not finish."));
    }, timeout);
    function listener(event) {
      const data = JSON.parse(event.data);
      if (data.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      if (data.error) {
        reject(new Error(data.error.message));
      } else {
        resolve(data.result);
      }
    }
    socket.addEventListener("message", listener);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

export async function evaluate(socket, expression, timeout = 15000) {
  const data = await webViewCommand(
    socket,
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    timeout,
  );
  if (data.exceptionDetails) throw new Error(data.result?.description);
  return data.result.value;
}

export async function invoke(socket, command, args, timeout) {
  const result = await evaluate(
    socket,
    `(async () => {
    try {
      return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  })()`,
    timeout,
  );
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
