// Go to a chat from an info screen (contact info, group info, the media
// gallery) with extra ChatScreen params (focusMessageId, openSearch, …).
// When that chat is already open under us in the stack, go BACK to it with the
// params merged in — never stack a second ChatScreen of the same chat.
const sid = (v) => {
  if (v == null || v === '') return '';
  if (typeof v === 'object') return String(v._id || v.id || v.userId || '');
  return String(v);
};

// Every id a ChatScreen route item may be known by.
const itemIds = (it = {}) => [
  it.chatId, it._id, it.groupId, it.group?._id,
].map(sid).filter(Boolean);

export const findChatRoute = (state, chatKeys) => {
  const keys = (Array.isArray(chatKeys) ? chatKeys : [chatKeys]).map(sid).filter(Boolean);
  if (!keys.length) return null;
  const routes = state?.routes || [];
  for (let i = routes.length - 1; i >= 0; i -= 1) {
    const r = routes[i];
    if (r?.name !== 'ChatScreen') continue;
    const ids = itemIds(r.params?.item || {});
    if (r.params?.chatId) ids.push(sid(r.params.chatId));
    if (ids.some((x) => keys.includes(x))) return r;
  }
  return null;
};

export const navigateToChat = (navigation, { chatKeys, item, params = {} }) => {
  if (!navigation) return;
  const match = findChatRoute(navigation.getState?.(), chatKeys);
  if (match && typeof navigation.popTo === 'function') {
    navigation.popTo('ChatScreen', { ...(match.params || {}), ...params }, { merge: true });
    return;
  }
  navigation.navigate('ChatScreen', { ...(item ? { item } : {}), ...params });
};

export default { navigateToChat, findChatRoute };
