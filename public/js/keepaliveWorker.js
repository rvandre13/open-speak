let timerId = null;

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'start') {
    const intervalMs = Number(msg.intervalMs) || 8000;
    if (timerId) clearInterval(timerId);
    timerId = setInterval(() => {
      self.postMessage({ type: 'tick' });
    }, intervalMs);
  } else if (msg.type === 'stop') {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
  }
};
