// hooks/useChatAutoDownloadRule.js
// Live per-chat auto-download rule (Step 20) for the Contact / Group info row.
import { useEffect, useState } from 'react';
import {
  getChatAutoDownloadRule,
  subscribeChatAutoDownloadRules,
  describeChatRule,
} from '../services/chatAutoDownloadRules';

export default function useChatAutoDownloadRule(chatId) {
  const [rule, setRule] = useState(null);
  useEffect(() => {
    if (!chatId) { setRule(null); return undefined; }
    let alive = true;
    const refresh = () => {
      getChatAutoDownloadRule(chatId).then((r) => { if (alive) setRule(r); }).catch(() => {});
    };
    refresh();
    const off = subscribeChatAutoDownloadRules((id) => { if (String(id) === String(chatId)) refresh(); });
    return () => { alive = false; off(); };
  }, [chatId]);
  return { rule, summary: describeChatRule(rule) };
}
