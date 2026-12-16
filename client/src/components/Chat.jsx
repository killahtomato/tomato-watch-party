import { useState, useEffect, useRef } from 'react';

function isEmojiOnly(text) {
  const value = String(text || '').replace(/[\s\uFE0F\u200D]/g, '');
  if (!value) return false;
  return Array.from(value).every((ch) => /\p{Extended_Pictographic}/u.test(ch));
}

export default function Chat({ userName, messages, onSend }) {
  const [input, setInput] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [emojiMart, setEmojiMart] = useState(null);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const popoverRef = useRef(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages]);

  useEffect(() => {
    if (!pickerOpen || emojiMart) return undefined;
    let cancelled = false;
    Promise.all([import('@emoji-mart/react'), import('@emoji-mart/data')])
      .then(([reactModule, dataModule]) => {
        if (!cancelled) setEmojiMart({ Picker: reactModule.default, data: dataModule.default });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [pickerOpen, emojiMart]);

  useEffect(() => {
    if (!pickerOpen) return undefined;
    const onPointerDown = (e) => {
      const inPopover = popoverRef.current && popoverRef.current.contains(e.target);
      const onToggle = e.target.closest && e.target.closest('.chat-emoji-btn');
      if (!inPopover && !onToggle) setPickerOpen(false);
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen]);

  const handleSend = (e) => {
    e.preventDefault();
    onSend(input);
    setInput('');
  };

  const insertEmoji = (emoji) => {
    const native = emoji && emoji.native ? emoji.native : '';
    if (!native) return;
    const el = inputRef.current;
    const start = el && Number.isInteger(el.selectionStart) ? el.selectionStart : input.length;
    const end = el && Number.isInteger(el.selectionEnd) ? el.selectionEnd : input.length;
    setInput(input.slice(0, start) + native + input.slice(end));
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const pos = start + native.length;
      el.setSelectionRange(pos, pos);
    });
    setPickerOpen(false);
  };

  const formatTime = (ts) => {
    const d = new Date(ts);
    let h = d.getHours();
    const m = d.getMinutes();
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${h}:${m.toString().padStart(2, '0')} ${ampm}`;
  };

  const getSystemIcon = (text) => {
    if (text.includes('DJ') && text.includes('joined')) return '\u{1FAA9}';
    if (text.includes('DJ') && text.includes('left')) return '\u{1F44B}';
    if (text.includes('joined')) return '\u{1F3AC}';
    if (text.includes('left')) return '\u{1F44B}';
    return '';
  };

  return (
    <div className="chat">
      <div className="chat-messages" ref={scrollRef}>
        {messages.length === 0 && <p className="chat-empty">No messages yet. Say hi!</p>}
        {messages.map((msg) => {
          const isSystem = msg.type === 'system';
          const isSelf = msg.name && msg.name.toLowerCase() === userName?.toLowerCase();
          return (
            <div
              key={msg.id}
              className={`chat-msg${isSystem ? ' system' : ''}${isSelf && !isSystem ? ' self' : ''}${!isSystem && isEmojiOnly(msg.text) ? ' emoji-only' : ''}`}
            >
              {isSystem ? (
                <span className="chat-system-text">
                  {getSystemIcon(msg.text)} {msg.text}
                </span>
              ) : (
                <>
                  <div className="chat-msg-header">
                    {msg.isHost && <span className="chat-host-crown">👑</span>}
                    <span className="chat-name">{msg.name}</span>
                    <span className="chat-timestamp">{formatTime(msg.timestamp)}</span>
                  </div>
                  <span className="chat-text">{msg.text}</span>
                </>
              )}
            </div>
          );
        })}
      </div>

      <div className="chat-composer">
        <button
          type="button"
          className="chat-emoji-btn"
          onClick={() => setPickerOpen((open) => !open)}
          title="Emoji"
          aria-label="Emoji"
        >
          🙂
        </button>
        <form className="chat-input" onSubmit={handleSend}>
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Type a message..."
            maxLength={500}
            enterKeyHint="send"
          />
          <button type="submit" disabled={!input.trim()}>
            Send
          </button>
        </form>
        {pickerOpen && emojiMart && (
          <div className="chat-emoji-popover" ref={popoverRef}>
            <emojiMart.Picker
              data={emojiMart.data}
              onEmojiSelect={insertEmoji}
              theme="auto"
              set="native"
              previewPosition="none"
              perLine={9}
              searchPosition="sticky"
              dynamicWidth
            />
          </div>
        )}
      </div>
    </div>
  );
}
