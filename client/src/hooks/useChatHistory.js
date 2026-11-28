import { useCallback, useEffect, useRef, useState } from 'react';

const MAX_MESSAGES = 200;
const SYSTEM_TTL_MS = 3500;

function seedMessages(initial) {
  const list = Array.isArray(initial) ? initial : [];
  const now = Date.now();
  const messages = [];
  const pending = [];

  for (const msg of list) {
    if (!msg) continue;
    if (msg.type !== 'system') {
      messages.push(msg);
      continue;
    }
    const remaining = SYSTEM_TTL_MS - (now - Number(msg.timestamp || 0));
    if (remaining <= 0) continue;
    messages.push(msg);
    pending.push({ id: msg.id, delay: remaining });
  }

  return { messages, pending };
}

function removeMessage(setMessages, timers, id) {
  setMessages((prev) => prev.filter((msg) => msg.id !== id));
  const timer = timers.current[id];
  if (timer) {
    clearTimeout(timer);
    delete timers.current[id];
  }
}

export function useChatHistory({ on, initialHistory } = {}) {
  const seeded = useRef(null);
  if (seeded.current === null) {
    seeded.current = seedMessages(initialHistory);
  }
  const [messages, setMessages] = useState(seeded.current.messages);
  const timers = useRef({});

  const schedule = useCallback((pending = []) => {
    Object.values(timers.current).forEach(clearTimeout);
    timers.current = {};
    for (const item of pending) {
      timers.current[item.id] = setTimeout(() => removeMessage(setMessages, timers, item.id), item.delay);
    }
  }, []);

  useEffect(() => {
    schedule(seeded.current.pending);
    return () => {
      Object.values(timers.current).forEach(clearTimeout);
      timers.current = {};
    };
  }, [schedule]);

  useEffect(() => {
    if (!on) return undefined;

    const append = (msg) => {
      setMessages((prev) => [...prev.slice(-(MAX_MESSAGES - 1)), msg]);
    };

    const unsubMessage = on('chat:message', (msg) => append(msg));

    const unsubSystem = on('chat:system', (msg) => {
      append(msg);
      timers.current[msg.id] = setTimeout(() => removeMessage(setMessages, timers, msg.id), SYSTEM_TTL_MS);
    });

    const unsubJoined = on('joined', (data) => {
      const history = seedMessages(Array.isArray(data?.chatHistory) ? data.chatHistory : []);
      setMessages(history.messages);
      schedule(history.pending);
    });

    return () => {
      unsubMessage?.();
      unsubSystem?.();
      unsubJoined?.();
    };
  }, [on, schedule]);

  const sendMessage = useCallback((text, emit) => {
    const value = String(text ?? '').trim().slice(0, 500);
    if (!value) return;
    emit('chat:message', { text: value });
  }, []);

  return { messages, sendMessage };
}
