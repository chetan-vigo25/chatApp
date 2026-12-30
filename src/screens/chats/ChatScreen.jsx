
import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import GroupSenderAvatar from '../../components/GroupSenderAvatar';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  Pressable,
  Animated,
  Image,
  TextInput,
  ScrollView,
  Platform,
  ToastAndroid,
  ActivityIndicator,
  RefreshControl,
  Modal,
  Alert,
  Keyboard,
  Dimensions,
  StatusBar,
  Linking,
  LayoutAnimation,
  UIManager,
  PanResponder,
  Easing,
  StyleSheet,
  DeviceEventEmitter,
  BackHandler,
  useWindowDimensions,
  AccessibilityInfo
} from "react-native";
import moment from "moment";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import * as Location from "expo-location";
import * as Contacts from "expo-contacts";
import { isFileNameCaption } from "../../utils/mediaCaption";
import { suspendAppLock, resumeAppLock } from "../../services/appLockGuard";
import { ensurePermission, PERMISSION_IDS } from "../../features/permissions/ensurePermission";
import useDelayedVisible from "../../hooks/useDelayedVisible";
import { useTheme, onColorFor, sentBubbleBgFor, outgoingPaletteFor, senderNameColorFor, withAlpha } from "../../contexts/ThemeContext";
import { useNetwork } from "../../contexts/NetworkContext";
import { FontAwesome6, AntDesign, Ionicons, MaterialIcons, MaterialCommunityIcons, Entypo } from "@expo/vector-icons";
import useChatLogic from "../../contexts/useChatLogic";
import { isOutgoingMessage } from "../../utils/messageDirection";
import { canEditMessage } from "../../utils/messageEditPolicy";
import { autoDownloadMessage, isAutoDownloadCandidate } from "../../services/autoDownloadRunner";
import { subscribeChatAutoDownloadRules } from "../../services/chatAutoDownloadRules";
import NetInfo from "@react-native-community/netinfo";
import { mentionsOf, inferMentionsFromText, splitTextOnMentions } from "../../utils/mentions";
import { useSelector, useDispatch } from "react-redux";
import { unblockUser } from "../../Redux/Reducer/Block/Block.reducer";
import ChatHeaderPresence from "../../presence/components/ChatHeaderPresence";
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as MediaLibrary from 'expo-media-library';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { BlurView } from 'expo-blur';
import { generateLocalVideoThumbnail } from '../../utils/thumbnailGenerator';
import * as Haptics from 'expo-haptics';
import * as IntentLauncher from 'expo-intent-launcher';
import { Audio } from 'expo-av';
import { Video, ResizeMode } from '../../components/ExpoAvVideoCompat';
import { ImageZoom } from '@likashefqet/react-native-image-zoom';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import Reanimated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import mediaDownloadManager, { MEDIA_DOWNLOAD_STATUS } from '../../services/MediaDownloadManager';
import localStorageService from '../../services/LocalStorageService';
import mediaService from '../../services/MediaService';
import { isRebasableAppPath } from '../../utils/mediaLocalPaths';
import { mediaDownloadSigned, toSecureMediaUri, mediaResolve, saveAssetToAlbum } from '../../utils/mediaService';
import ReportBottomSheet from '../../components/ReportBottomSheet';
import ChatWallpaper from '../../components/ChatWallpaper';
import AttachmentSheet from '../../components/AttachmentSheet';
import MentionSuggestions, { useMentions } from '../../components/MentionInput';
import ReplyPreviewBox from '../../components/ReplyPreviewBox';
import ScheduleTimePicker from '../../components/ScheduleTimePicker';
import DatePickerSheet from '../../components/DatePickerSheet';
import { SearchFilterChips, SearchResultsList } from '../../components/ChatSearchPanel';
import useChatSearch from '../../hooks/useChatSearch';
import { messageAtDate } from '../../services/chatSearchService';
import { resolveDateFilter } from '../../utils/chatSearch';
import ReplyBubble from '../../components/ReplyBubble';
import MessageTicks, { TICK_SIZE } from '../../components/MessageTicks';
import StatusReplyPreview from '../../components/StatusReplyPreview';
import StatusUnavailableModal from '../../components/StatusUnavailableModal';
import { showMediaUnavailable, subscribeMediaUnavailable } from '../../utils/mediaUnavailableBus';
import { isServerMediaId, unavailableReasonText } from '../../utils/mediaRef';
import { registerShareFanout } from '../../services/shareFanout';
import { isInWhatsappMediaFolder, whatsappMediaFileExists } from '../../utils/whatsappMediaFolders';
import { AppState as RNAppState } from 'react-native';
import { statusServices } from '../../Redux/Services/Status/Status.Services';
import LocationBubble from '../../components/LocationBubble';
import { readLocation } from '../../utils/locationMessage';
import { newLocationRequestId, onLocationPicked } from '../../utils/locationPickBridge';
import { stopLiveShare } from '../../services/liveLocationShare';
import AlbumMessage from '../../components/AlbumMessage';
import UploadRing from '../../components/UploadRing';
import Svg, { Circle as SvgCircle, Path as SvgPath } from 'react-native-svg';
import BlurGateImage from '../../components/BlurGateImage';
import AppImage from '../../components/AppImage';
import ReactionPicker from '../../components/ReactionPicker';
import ReactionBar from '../../components/ReactionBar';
import ReactionDetailSheet from '../../components/ReactionDetailSheet';
import MenuPopover, { menuCardHeight } from '../../components/MenuPopover';
import useContactDirectory from '../../hooks/useContactDirectory';
import useDisplayName from '../../hooks/useDisplayName';
import ContactDatabase from '../../services/ContactDatabase';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import * as ScreenCapture from 'expo-screen-capture';
import { apiCall } from '../../Config/Https';
import { BACKEND_URL } from '@env';
import ChatDatabase from '../../services/ChatDatabase';
import LinkPreviewCard from '../../components/LinkPreviewCard';
import { getSocket, isSocketConnected } from '../../Redux/Services/Socket/socket';
import CallButtons from '../../calls/components/CallButtons';
import { isSelfChatId } from '../../utils/selfChat';
import { isBusinessChat, BUSINESS_SUBTITLE, BUSINESS_COMPOSER_NOTICE } from '../../utils/businessChat';
import GroupCallButtons from '../../calls/components/GroupCallButtons';
import { useCall } from '../../calls/useCall';
import CallMessageBubble from '../../calls/components/CallMessageBubble';
import BusinessMessageCard from '../../components/BusinessMessageCard';
import { fetchBusinessMedia, deleteBusinessMedia } from '../../services/businessMedia';
// Message-body text only. Everything else on this screen keeps React
// Native's <Text>: names, timestamps, ticks, menus and system rows must
// never be sent to a translation API.
import { translateDetailed, ensureTranslationCacheReady, peekTranslation, willTranslate, getRetryDelay, needsSystemFont, useLanguage } from "../../components/Translate";
import { isTranslationOff } from "../../constant/languages";
import TranslatingBubble from "../../components/TranslatingBubble";
import { renderSystemMessage } from '../../utils/systemMessage';
import AppSearchBar from '../../components/AppSearchBar';
import { loadChatDrafts, getChatDraft, setChatDraft } from '../../services/chatDraftStore';
import { audioPlaybackStore, VoiceNoteLive } from './audioPlaybackStore';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
// MAX_MEDIA_BUBBLE_WIDTH / bubble width cap are derived from the CURRENT window
// inside the component (useWindowDimensions) so rotation, split-screen and
// tablets are handled; only the constants below are static.
// How long the open-at-message scroll waits for the target row to render.
const FOCUS_RENDER_WAIT_MS = 4000;
// Walk to a row that isn't rendered yet: one try per step (each failed try
// jumps to a better estimate), at most this many steps.
const SCROLL_WALK_STEP_MS = 250;
const SCROLL_WALK_MAX_STEPS = 30;
// Focus window (see focusAnchorId): used when the target is this far back;
// keeps this many newer rows above it; grows by FOCUS_EXPAND_ROWS whenever the
// user scrolls within FOCUS_EXPAND_AT_PX of its newest edge.
const FOCUS_WINDOW_MIN_INDEX = 30;
const FOCUS_NEWER_ROWS = 10;
const FOCUS_EXPAND_ROWS = 60;
const FOCUS_EXPAND_AT_PX = 600;
const LIVE_MVCP = { minIndexForVisible: 0, autoscrollToTopThreshold: 5 };
const FOCUS_MVCP = { minIndexForVisible: 0 };
const BUBBLE_MAX_PX = 560; // tablet cap for a message bubble
const MEDIA_BUBBLE_MAX_PX = 480;

// Long-press action popover geometry.
// The wrapper has to fit the quick-reaction pill (6 × 40 pt emoji buttons + a
// 36 pt "+" + padding ≈ 286), which is wider than the action card — so the
// wrapper is sized to the pill and `alignItems` pins both to the bubble's side.
const MENU_WRAP_W = Math.min(290, SCREEN_WIDTH - 24);
// pill 44 + its 6 pt top margin + the 8 pt gap down to the card.
const MENU_PICKER_H = 58;
const MIN_MEDIA_BUBBLE_WIDTH = 120;
const MAX_MEDIA_BUBBLE_HEIGHT = 280;
const MIN_MEDIA_BUBBLE_HEIGHT = 96;
const LARGE_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const RICH_TEXT_CHAR_LIMIT = 520;
const RICH_TEXT_COLLAPSED_LINES = 30;
const RICH_PARSE_CACHE_LIMIT = 500;
// A chat-message translation may fail transiently (rate limit, offline). It stays
// retryable, but not forever — a dead network must not spin requests per render.
const TRANSLATION_MAX_ATTEMPTS = 3;
/** Floor for the self-heal timer, so a flapping network can't busy-loop it. */
const TRANSLATION_RETRY_MIN_MS = 6000;
/**
 * How long a bubble may show the translating placeholder before it gives up and
 * renders the ORIGINAL text instead. A message is never lost to a slow (or
 * failed, or still-downloading) translation — the loader is a wait, not a wall.
 *
 * On-device translation is milliseconds once the model is warm, so for most
 * messages the placeholder never even paints. The window that made this visible
 * is the one right after the reader CHANGES language: every message on screen
 * needs a fresh pass, and the first few run while ML Kit is still spinning up.
 *
 * This used to be an 800ms window during which the row was not drawn AT ALL,
 * sized for "on-device is fast enough that nobody notices a hidden row". They
 * did notice: a language switch blanked the thread and then popped the messages
 * back in English before finally translating them. The row now keeps its place
 * and shows TranslatingBubble in the same window, which is what buys the extra
 * time here — a visible loader is far cheaper to wait on than a missing message.
 */
const TRANSLATION_LOADER_MAX_MS = 2000;
/** Shared empty set for "no bubble is waiting on a translation". */
const NO_TRANSLATING_KEYS = new Set();

/**
 * Which rows the message translator is allowed to touch.
 *
 * `deletedFor` is deliberately NOT tested for truthiness: it is an array of the
 * users who deleted the message for themselves, so a message another
 * participant removed from their own view is a normal, visible message here —
 * a bare `|| msg.deletedFor` skipped it forever. Delete-for-everyone is already
 * covered: it sets `isDeleted` and rewrites the row to type 'system'.
 *
 * @mentions are skipped outright — translating them mangles the names and
 * invalidates the mention offsets.
 *
 * So is CODE. The translator replaces the whole message body, and the bubble
 * re-parses that result — so a shared snippet came back with its keywords and
 * identifiers translated, i.e. corrupted. Both fenced (```) and auto-detected
 * code are left exactly as the sender typed them.
 *
 * `looksLikeCode` is declared below this function; that is fine, because this
 * only ever runs from an effect, long after the module has evaluated.
 */
const containsCode = (text) => text.includes('```') || looksLikeCode(text);

const isTranslatableMessage = (msg) => (
  Boolean(msg)
  && msg.type === 'text'
  && !msg.isDeleted
  && !mentionsOf(msg)
  && typeof msg.text === 'string'
  && !containsCode(msg.text)
);

// Auto-detect unfenced code (Teams-style): a multi-line message where most
// lines carry code signals (keywords, tag/brace/semicolon shapes, indentation)
// renders as a code block even without ``` fences. MUST stay in sync with
// looksLikeCode in chat-website/src/utils/textFormatter.js so a message shows
// the same way on both clients.
const CODE_LINE_START_RE = /^\s*(?:import\s|export\s|function[\s(]|const\s|let\s|var\s|def\s|class\s|return[\s;]|if\s*\(|for\s*\(|while\s*\(|switch\s*\(|try\s*{|catch\s*\(|#include|#!\/|public\s|private\s|protected\s|package\s|using\s|console\.|print\s*\(|echo\s|SELECT\s|INSERT\s|UPDATE\s|<\/?[A-Za-z][\w.-]*(?:\s|\/?>)|[}\])];?,?\s*$|\/\/|\/\*|\*\/|#\s|--\s)/;
const CODE_LINE_END_RE = /[;{}]\s*$|=>\s*{?\s*$|\)\s*{\s*$|,\s*$/;
const looksLikeCode = (text = '') => {
  if (!text || text.length < 24) return false;
  const nonEmpty = String(text).split('\n').filter((l) => l.trim());
  if (nonEmpty.length < 3) return false;
  let signals = 0;
  let indented = 0;
  for (const line of nonEmpty) {
    if (CODE_LINE_START_RE.test(line) || CODE_LINE_END_RE.test(line)) signals += 1;
    if (/^(?: {2,}|\t)/.test(line)) indented += 1;
  }
  return signals >= 2 && (signals + indented * 0.5) / nonEmpty.length >= 0.5;
};
const AUDIO_RECORDING_MAX_MS = 120000;


// Date chip colours — shared by the inline day separator and the floating
// sticky badge, which are the same chip in two places and had drifted into two
// slightly different sets of literals.
//
// The dark values used to be rgba(25,40,55,·) — a blue-grey mixed for the old
// #0B141A chat ground. On true black, next to the darkened received bubbles,
// that chip was the palest thing on the screen: a date label was out-shouting
// the messages. It now sits at the received-bubble value with a hairline, so it
// reads as the same family of surface, one step quieter.
const dateChipColors = (theme) => ({
  bg: theme.colors.dateChipBg,
  border: theme.colors.systemBorder,
  text: theme.colors.systemText,
});


// Theme-aware chat wallpaper. Rendered as a tiled SVG doodle pattern
// (WhatsApp-style) — see components/ChatWallpaper. No raster image assets.

const EMOJI_SECTIONS = {
  smileys: [
    '😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂', '🙂', '🙃', '🫠', '😉', '😊', '😇',
    '🥰', '😍', '🤩', '😘', '😗', '😚', '😙', '🥲', '😋', '😛', '😜', '🤪', '😝', '🤑',
    '🤗', '🤭', '🫢', '🫣', '🤫', '🤔', '🫡', '🤐', '🤨', '😐', '😑', '😶', '🫥', '😏',
    '😒', '🙄', '😬', '🤥', '😌', '😔', '😪', '🤤', '😴', '😷', '🤒', '🤕', '🤢', '🤮',
    '🤧', '🥵', '🥶', '🥴', '😵', '🤯', '🤠', '🥳', '🥸', '😎', '🤓', '🧐', '😕', '🫤',
    '😟', '🙁', '😮', '😯', '😲', '😳', '🥺', '🥹', '😦', '😧', '😨', '😰', '😥', '😢',
    '😭', '😱', '😖', '😣', '😞', '😓', '😩', '😫', '🥱', '😤', '😡', '😠', '🤬', '😈',
    '👿', '💀', '💩', '🤡', '👹', '👺', '👻', '👽', '🤖', '😺', '😸', '😹', '😻', '😼',
  ],
  gestures: [
    '👋', '🤚', '🖐️', '✋', '🖖', '🫱', '🫲', '🫳', '🫴', '👌', '🤌', '🤏', '✌️', '🤞',
    '🫰', '🤟', '🤘', '🤙', '👈', '👉', '👆', '🖕', '👇', '☝️', '👍', '👎', '✊', '👊',
    '🤛', '🤜', '👏', '🙌', '🫶', '👐', '🤲', '🙏', '✍️', '💅', '🤳', '💪', '🦾', '🦵',
    '🦶', '👂', '👃', '🧠', '👀', '👁️', '👅', '👄', '🫦', '💋', '🩸', '💯', '💢', '💥',
  ],
  animals: [
    '🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐻‍❄️', '🐨', '🐯', '🦁', '🐮', '🐷',
    '🐸', '🐵', '🙈', '🙉', '🙊', '🐒', '🐔', '🐧', '🐦', '🐤', '🦆', '🦅', '🦉', '🦇',
    '🐺', '🐗', '🐴', '🦄', '🐝', '🪲', '🐛', '🦋', '🐌', '🐞', '🐜', '🦗', '🕷️', '🦂',
    '🐢', '🐍', '🦎', '🦖', '🐙', '🦑', '🦐', '🦀', '🐡', '🐠', '🐟', '🐬', '🐳', '🐋',
    '🦈', '🐊', '🐅', '🐆', '🦓', '🦍', '🦣', '🐘', '🦏', '🐪', '🐫', '🦒', '🦘', '🐃',
    '🐎', '🐖', '🐏', '🐑', '🐐', '🦌', '🐕', '🐩', '🐈', '🐓', '🦃', '🦚', '🦜', '🐉',
    '🌵', '🌲', '🌳', '🌴', '🌱', '🌿', '☘️', '🍀', '🎋', '🍃', '🍂', '🍁', '🌾', '🌷',
    '🌹', '🥀', '🌺', '🌸', '🌼', '🌻', '🌞', '🌝', '🌙', '⭐', '🌟', '✨', '⚡', '🔥',
  ],
  food: [
    '🍏', '🍎', '🍐', '🍊', '🍋', '🍌', '🍉', '🍇', '🍓', '🫐', '🍈', '🍒', '🍑', '🥭',
    '🍍', '🥥', '🥝', '🍅', '🍆', '🥑', '🥦', '🥬', '🥒', '🌶️', '🫑', '🌽', '🥕', '🫒',
    '🧄', '🧅', '🥔', '🍠', '🥐', '🥯', '🍞', '🥖', '🧀', '🥚', '🍳', '🧈', '🥞', '🧇',
    '🥓', '🥩', '🍗', '🍖', '🌭', '🍔', '🍟', '🍕', '🥪', '🌮', '🌯', '🫔', '🥗', '🥘',
    '🍝', '🍜', '🍲', '🍛', '🍣', '🍱', '🥟', '🦪', '🍤', '🍙', '🍚', '🍘', '🍥', '🥠',
    '🍢', '🍡', '🍧', '🍨', '🍦', '🥧', '🧁', '🍰', '🎂', '🍮', '🍭', '🍬', '🍫', '🍿',
    '🍩', '🍪', '🌰', '🥜', '🍯', '🥛', '🍼', '☕', '🍵', '🧃', '🥤', '🧋', '🍺', '🍷',
  ],
  activities: [
    '⚽', '🏀', '🏈', '⚾', '🥎', '🎾', '🏐', '🏉', '🥏', '🎱', '🪀', '🏓', '🏸', '🏒',
    '🏑', '🥍', '🏏', '🥅', '⛳', '🪁', '🎣', '🤿', '🎽', '🛹', '🛼', '🛷', '⛸️', '🥌',
    '🎿', '⛷️', '🏂', '🏋️', '🤼', '🤸', '⛹️', '🤺', '🤾', '🏌️', '🏇', '🧘', '🏄', '🏊',
    '🤽', '🚣', '🧗', '🚵', '🚴', '🏆', '🥇', '🥈', '🥉', '🏅', '🎖️', '🎗️', '🎫', '🎟️',
    '🎪', '🤹', '🎭', '🎨', '🎬', '🎤', '🎧', '🎼', '🎹', '🥁', '🎷', '🎺', '🎸', '🪕',
    '🎻', '🎲', '♟️', '🎯', '🎳', '🎮', '🕹️', '🎰', '🧩', '🎉', '🎊', '🎈', '🎁', '🎀',
  ],
  travel: [
    '🚗', '🚕', '🚙', '🚌', '🚎', '🏎️', '🚓', '🚑', '🚒', '🚐', '🛻', '🚚', '🚛', '🚜',
    '🦯', '🦽', '🦼', '🛴', '🚲', '🛵', '🏍️', '🛺', '🚨', '🚔', '🚍', '🚘', '🚖', '🚡',
    '🚠', '🚟', '🚃', '🚋', '🚞', '🚝', '🚄', '🚅', '🚈', '🚂', '🚆', '🚇', '🚊', '🚉',
    '✈️', '🛫', '🛬', '🛩️', '💺', '🛰️', '🚀', '🛸', '🚁', '🛶', '⛵', '🚤', '🛥️', '🛳️',
    '⛴️', '🚢', '⚓', '⛽', '🚧', '🚦', '🚥', '🗺️', '🗿', '🗽', '🗼', '🏰', '🏯', '🏟️',
    '🎡', '🎢', '🎠', '⛲', '⛱️', '🏖️', '🏝️', '🏜️', '🌋', '⛰️', '🏔️', '🗻', '🏕️', '⛺',
  ],
  objects: [
    '⌚', '📱', '💻', '⌨️', '🖥️', '🖨️', '🖱️', '💽', '💾', '💿', '📷', '📸', '📹', '🎥',
    '📞', '☎️', '📟', '📠', '📺', '📻', '🎙️', '⏰', '⏱️', '⏲️', '🕰️', '🔋', '🔌', '💡',
    '🔦', '🕯️', '🧯', '🛢️', '💸', '💵', '💴', '💶', '💷', '🪙', '💰', '💳', '💎', '⚖️',
    '🔧', '🔨', '⚒️', '🛠️', '🪛', '🔩', '⚙️', '🧰', '🧲', '🔫', '💣', '🪦', '🔪', '🗡️',
    '🚪', '🪑', '🚽', '🚿', '🛁', '🧴', '🧷', '🧹', '🧺', '🧻', '🪣', '🧼', '🪥', '🧽',
    '🔑', '🗝️', '🔒', '🔓', '📦', '📫', '📬', '📭', '✉️', '📧', '📝', '📚', '📖', '🔖',
  ],
  symbols: [
    '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🤎', '💔', '❣️', '💕', '💞', '💓',
    '💗', '💖', '💘', '💝', '💟', '☮️', '✝️', '☪️', '🕉️', '☸️', '✡️', '🔯', '🕎', '☯️',
    '☦️', '⛎', '♈', '♉', '♊', '♋', '♌', '♍', '♎', '♏', '♐', '♑', '♒', '♓',
    '🆔', '⚛️', '🉑', '☢️', '☣️', '📴', '📳', '🈶', '🈚', '🈸', '🈺', '🈷️', '✴️', '🆚',
    '✅', '❎', '➕', '➖', '➗', '✖️', '♾️', '‼️', '⁉️', '❓', '❔', '❕', '❗', '〰️',
    '🔆', '🔅', '⚠️', '🚸', '🔱', '⚜️', '🔰', '♻️', '✳️', '❇️', '💲', '💱', '©️', '®️',
  ],
};

// ── Fullscreen-viewer custom video controls (Android) ──────────────────────
// The expo-av `useNativeControls` bar (ExoPlayer) is drawn at the very bottom of
// the video surface, which — with the app rendering edge-to-edge — lands BEHIND
// the Android navigation buttons. This WhatsApp-style bar replaces it: play/pause
// + a draggable seek bar + time labels, lifted above the nav bar with
// paddingBottom: insets.bottom. iOS keeps native controls (they respect the home
// indicator already), so this only renders on Android.
const fmtViewerTime = (ms) => {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
};

const VideoViewerControls = React.memo(function VideoViewerControls({
  isPlaying, positionMillis, durationMillis, onTogglePlay, onSeek, insetsBottom, accent,
}) {
  const [trackW, setTrackW] = useState(0);
  const [labelMs, setLabelMs] = useState(0);
  const trackWRef = useRef(0);
  const draggingRef = useRef(false);
  // Single Animated value (0..1) that DRIVES the bar. Instead of hopping to each
  // 250ms status update (visible stepping), we glide it continuously to the end
  // over the remaining time while playing, and only re-anchor when reality drifts
  // (a seek or buffer stall) — so the bar moves as smoothly as WhatsApp's.
  const progress = useRef(new Animated.Value(0)).current;

  const dur = durationMillis > 0 ? durationMillis : 0;

  useEffect(() => {
    if (draggingRef.current) return; // never fight an active drag
    if (dur <= 0) { progress.stopAnimation(); progress.setValue(0); setLabelMs(0); return; }
    const reported = Math.max(0, Math.min(1, positionMillis / dur));
    setLabelMs(positionMillis);
    progress.stopAnimation((currentVal) => {
      const cur = typeof currentVal === 'number' ? currentVal : reported;
      // Keep gliding from where the bar already is if it's tracking reality
      // closely (avoids a tiny backward jitter every status tick); snap only on a
      // real jump (seek / stall).
      const startFrom = Math.abs(cur - reported) > 0.04 ? reported : cur;
      progress.setValue(startFrom);
      if (isPlaying) {
        Animated.timing(progress, {
          toValue: 1,
          duration: Math.max(0, dur * (1 - startFrom)),
          easing: Easing.linear,
          useNativeDriver: false,
        }).start();
      }
    });
  }, [positionMillis, durationMillis, isPlaying, dur, progress]);

  const applyX = (x) => {
    const w = trackWRef.current;
    if (w <= 0) return 0;
    const r = Math.max(0, Math.min(1, x / w));
    progress.stopAnimation();
    progress.setValue(r);
    if (dur > 0) setLabelMs(r * dur);
    return r;
  };

  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      // Keep the gesture on the seek bar so it never pages the album underneath.
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => { draggingRef.current = true; applyX(e.nativeEvent.locationX); },
      onPanResponderMove: (e) => { applyX(e.nativeEvent.locationX); },
      onPanResponderRelease: (e) => {
        const r = applyX(e.nativeEvent.locationX);
        draggingRef.current = false;
        onSeek(r);
      },
      onPanResponderTerminate: () => { draggingRef.current = false; },
    })
  ).current;

  const accentColor = accent || '#03b0a2'; // brand teal, not WhatsApp green
  const widthInterp = progress.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'], extrapolate: 'clamp' });
  const thumbLeft = progress.interpolate({ inputRange: [0, 1], outputRange: [0, Math.max(0, trackW - 14)], extrapolate: 'clamp' });

  return (
    <View
      style={{
        position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 30,
        paddingBottom: (insetsBottom || 0) + 12, paddingTop: 12, paddingHorizontal: 14,
        backgroundColor: 'rgba(0,0,0,0.35)',
        flexDirection: 'row', alignItems: 'center',
      }}
    >
      <TouchableOpacity onPress={onTogglePlay} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }} style={{ paddingRight: 12 }}>
        <Ionicons name={isPlaying ? 'pause' : 'play'} size={26} color="#fff" />
      </TouchableOpacity>
      <Text style={{ color: '#fff', fontSize: 12, width: 42, fontVariant: ['tabular-nums'] }}>
        {fmtViewerTime(labelMs)}
      </Text>
      <View
        style={{ flex: 1, height: 28, justifyContent: 'center', marginHorizontal: 8 }}
        onLayout={(ev) => { const w = ev.nativeEvent.layout.width; trackWRef.current = w; setTrackW(w); }}
        {...pan.panHandlers}
      >
        <View style={{ height: 3, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.3)' }}>
          <Animated.View style={{ height: 3, borderRadius: 2, width: widthInterp, backgroundColor: accentColor }} />
        </View>
        <Animated.View style={{ position: 'absolute', left: thumbLeft, width: 14, height: 14, borderRadius: 7, backgroundColor: accentColor }} />
      </View>
      <Text style={{ color: '#fff', fontSize: 12, width: 42, textAlign: 'right', fontVariant: ['tabular-nums'] }}>
        {fmtViewerTime(dur)}
      </Text>
    </View>
  );
});

// View Once ring glyph (shared by all 4 bubble states). variant:
//  'solid'  — full solid ring + "1"          (received · unopened)
//  'half'   — top half solid, bottom dashed  (sent · unopened)
//  'dashed' — full dashed ring + dashed dot  (opened / expired)
const ViewOnceGlyph = React.memo(function ViewOnceGlyph({ variant, color, size = 34 }) {
  const r = size / 2 - 2.5;
  const c = size / 2;
  const dash = [3.1, 3.4];
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} style={{ position: 'absolute' }}>
        {variant === 'half' ? (
          <>
            <SvgPath
              d={`M ${c - r} ${c} A ${r} ${r} 0 0 1 ${c + r} ${c}`}
              stroke={color}
              strokeWidth={2}
              strokeLinecap="round"
              fill="none"
            />
            <SvgPath
              d={`M ${c + r} ${c} A ${r} ${r} 0 0 1 ${c - r} ${c}`}
              stroke={color}
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray={dash}
              fill="none"
            />
          </>
        ) : (
          <SvgCircle
            cx={c}
            cy={c}
            r={r}
            stroke={color}
            strokeWidth={2}
            strokeDasharray={variant === 'dashed' ? dash : undefined}
            strokeLinecap="round"
            fill="none"
          />
        )}
        {variant === 'dashed' && (
          <SvgCircle
            cx={c}
            cy={c}
            r={size * 0.13}
            stroke={color}
            strokeWidth={1.4}
            strokeDasharray={[2.2, 2.4]}
            fill="none"
          />
        )}
      </Svg>
      {variant !== 'dashed' && (
        <Text
          allowFontScaling={false}
          style={{ fontSize: size * 0.38, fontWeight: '700', color, lineHeight: size * 0.46 }}
        >
          1
        </Text>
      )}
    </View>
  );
});

const ChatInputBar = React.memo(React.forwardRef(function ChatInputBar({
  theme,
  isDarkMode,
  chatColor,
  text,
  pendingMedia,
  isInputFocused,
  isSearching,
  showEmojiPanel,
  onTextChange,
  onSelectionChange,
  onFocus,
  onBlur,
  onOpenEmoji,
  onOpenAttachment,
  onRemovePendingMedia,
  onToggleViewOnce,
  onSubmit,
  onSchedule,
  canSchedule,
  mentionSuggestionsNode,
}, ref) {
  const hasContent = Boolean(text.trim() || pendingMedia);
  // Long-press Send → schedule. Text only: message:schedule carries text and
  // nothing else, so an attachment / reply / edit would be silently dropped.
  const scheduleEnabled = Boolean(canSchedule && onSchedule && text.trim() && !pendingMedia && !isSearching);
  const openSchedulePicker = useCallback(() => {
    try { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium); } catch (_) { /* */ }
    setShowSchedulePicker(true);
  }, []);
  const showAttachment = !hasContent;
  const [showSchedulePicker, setShowSchedulePicker] = useState(false);
  // Composer pill surface. It used to be theme.colors.cardBackground for both
  // modes, which broke at both ends now that the chat wallpaper is transparent
  // (the screen sits on theme.colors.background):
  //   dark  — cardBackground #16222C is a fairly light blue-grey; against the
  //           true-black chat ground it read as a pale patch stuck to the
  //           bottom rather than a control resting on the screen. A deeper
  //           surface keeps the elevation without the glare.
  //   light — cardBackground is #ffffff, the same as the background, so the
  //           pill's only edge was a 0.08-opacity shadow.
  // Both now get a hairline border, so the input's shape is defined in either
  // theme instead of relying on the shadow alone.
  const composerBg = theme.colors.composerBg;
  const composerBorder = isDarkMode ? 'rgba(233,237,239,0.10)' : theme.colors.border;
  const iconColor = theme.colors.iconColor;
  const inputTextColor = theme.colors.composerText;
  const pendingTextColor = theme.colors.composerText;
  const placeholderColor = theme.colors.composerPlaceholder;

  // White on the brand teal (kept, Q4); a custom accent derives its ink so a
  // light swatch never gets a white glyph.
  const sendIconColor = (!chatColor || chatColor === theme.colors.themeColor) ? '#FFFFFF' : onColorFor(chatColor);

  const sendAnim = useRef(new Animated.Value(hasContent ? 1 : 0)).current;
  const attachAnim = useRef(new Animated.Value(showAttachment ? 1 : 0)).current;
  const submitScale = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    Animated.timing(sendAnim, {
      toValue: hasContent ? 1 : 0,
      duration: 100,
      useNativeDriver: true,
    }).start();
  }, [sendAnim, hasContent]);

  useEffect(() => {
    Animated.timing(attachAnim, {
      toValue: showAttachment ? 1 : 0,
      duration: 100,
      useNativeDriver: false,
    }).start();
  }, [attachAnim, showAttachment]);

  const handlePressInSubmit = () => {
    Animated.timing(submitScale, {
      toValue: 0.94,
      duration: 60,
      useNativeDriver: true,
    }).start();
  };

  const handlePressOutSubmit = () => {
    Animated.timing(submitScale, {
      toValue: 1,
      duration: 60,
      useNativeDriver: true,
    }).start();
  };

  return (
    // Column, not row: the mention dropdown is a real child laid out ABOVE the
    // composer instead of an absolutely-positioned overlay hanging outside this
    // view. Android clips touch dispatch to a parent's bounds, so the old
    // `position:absolute; bottom:100%` list drew fine but received no touches —
    // it could not be scrolled at all, while iOS (which does not clip) worked.
    <View
      style={{
        flexDirection: 'column',
        backgroundColor: 'transparent',
        overflow: 'visible',
        borderWidth: 0,
        zIndex: 10,
      }}
    >
      {mentionSuggestionsNode}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'flex-end',
          paddingHorizontal: 10,
          paddingTop: 8,
          paddingBottom: Platform.OS === 'ios' ? 12 : 10,
        }}
      >
      <Animated.View
        style={{
          flex: 1,
          minHeight: 52,
          borderRadius: 26,
          paddingHorizontal: 8,
          paddingVertical: 2,
          backgroundColor: composerBg,
          borderWidth: 1.5,
          // Focus ring wins; otherwise the hairline keeps the pill readable on
          // a same-coloured background (light) and un-glaring on black (dark).
          borderColor: isInputFocused ? theme.colors.themeColor : composerBorder,
          justifyContent: 'center',
          overflow: 'hidden',
          shadowColor: theme.colors.shadow,
          shadowOffset: { width: 0, height: 3 },
          shadowOpacity: 0.08,
          shadowRadius: 8,
          elevation: 1,
        }}
      >

        <View style={{ flexDirection: 'row', alignItems: 'flex-end' }}>
          <TouchableOpacity
            onPress={onOpenEmoji}
            accessibilityRole="button"
            accessibilityLabel={showEmojiPanel ? "Open keyboard" : "Open emoji panel"}
            activeOpacity={0.75}
            style={{
              width: 44,
              height: 44,
              borderRadius: 22,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Entypo name={showEmojiPanel ? "keyboard" : "emoji-happy"} size={22} color={iconColor} />
          </TouchableOpacity>

          <View
            style={{
              flex: 1,
              minHeight: 40,
              maxHeight: 120,
              justifyContent: 'center',
              paddingLeft: 2,
              paddingRight: 2,
            }}
          >
            {pendingMedia ? (
              <View style={{ gap: 6 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  {pendingMedia.isAlbum ? (
                    <>
                      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        {(pendingMedia.files || []).slice(0, 4).map((f, i) => (
                          <Image
                            key={`${f.uri}_${i}`}
                            source={{ uri: f.uri }}
                            style={{ width: 34, height: 34, borderRadius: 8, marginLeft: i === 0 ? 0 : -10, borderWidth: 1.5, borderColor: '#00000022' }}
                          />
                        ))}
                      </View>
                      <Text style={{ color: pendingTextColor, flex: 1, fontSize: 13 }} numberOfLines={1}>
                        {(pendingMedia.files || []).length} items selected
                      </Text>
                    </>
                  ) : (
                    <>
                      <Image source={{ uri: pendingMedia.file.uri }} style={{ width: 34, height: 34, borderRadius: 8 }} />
                      <Text style={{ color: pendingTextColor, flex: 1, fontSize: 13 }} numberOfLines={2}>
                        {pendingMedia.file.name || 'Media ready to send'}
                      </Text>
                    </>
                  )}
                  {!pendingMedia.isAlbum
                    && ['image', 'video'].includes(pendingMedia.type === 'document' ? '' : pendingMedia.type)
                    && onToggleViewOnce ? (
                    <TouchableOpacity
                      onPress={onToggleViewOnce}
                      hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: Boolean(pendingMedia.viewOnce) }}
                      accessibilityLabel={pendingMedia.viewOnce ? 'View once on' : 'View once'}
                      style={{
                        width: 26,
                        height: 26,
                        borderRadius: 13,
                        borderWidth: 1.5,
                        borderColor: pendingMedia.viewOnce ? chatColor : iconColor,
                        backgroundColor: pendingMedia.viewOnce ? chatColor : 'transparent',
                        alignItems: 'center',
                        justifyContent: 'center',
                        marginRight: 6,
                      }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '700', color: pendingMedia.viewOnce ? '#FFFFFF' : iconColor }}>1</Text>
                    </TouchableOpacity>
                  ) : null}
                  <TouchableOpacity
                    onPress={onRemovePendingMedia}
                    hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                    accessibilityRole="button"
                    accessibilityLabel="Remove selected media"
                  >
                    <Ionicons name="close-circle" size={20} color={iconColor} />
                  </TouchableOpacity>
                </View>
                {pendingMedia.isAlbum ? (
                  <TextInput
                    keyboardAppearance={isDarkMode ? 'dark' : 'light'}
                    placeholder="Add a caption..."
                    value={text}
                    onChangeText={onTextChange}
                    placeholderTextColor={placeholderColor}
                    accessibilityLabel="Album caption input"
                    style={{ fontSize: 14, color: pendingTextColor, paddingVertical: 2 }}
                  />
                ) : null}
              </View>
            ) : (
              <TextInput
                keyboardAppearance={isDarkMode ? 'dark' : 'light'}
                ref={ref}
                placeholder="Message"
                value={text}
                onChangeText={onTextChange}
                multiline
                onSelectionChange={onSelectionChange}
                onFocus={onFocus}
                onBlur={onBlur}
                placeholderTextColor={placeholderColor}
                editable={!isSearching}
                // Auto-grow is handled NATIVELY by multiline + minHeight/maxHeight
                // (no JS per-keystroke height loop, which caused typing lag). The
                // field grows up to maxHeight then scrolls internally.
                scrollEnabled
                textAlignVertical="center"
                accessibilityLabel="Message input"
                maxFontSizeMultiplier={1.5}
                style={{
                  fontSize: 15,
                  color: inputTextColor,
                  fontFamily: 'Roboto-Regular',
                  minHeight: 40,
                  maxHeight: 120,
                  paddingTop: Platform.OS === 'ios' ? 6 : 4,
                  paddingBottom: Platform.OS === 'ios' ? 6 : 4,
                }}
              />
            )}
          </View>

          <Animated.View
            style={{
              width: attachAnim.interpolate({ inputRange: [0, 1], outputRange: [0, 44] }),
              opacity: attachAnim,
              transform: [
                {
                  translateX: attachAnim.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }),
                },
              ],
              overflow: 'hidden',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: 2,
            }}
          >
            <TouchableOpacity
              onPress={onOpenAttachment}
              accessibilityRole="button"
              accessibilityLabel="Open attachment menu"
              activeOpacity={0.75}
              style={{
                width: 44,
                height: 44,
                borderRadius: 22,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Ionicons name="attach" size={25} color={iconColor} />
            </TouchableOpacity>
          </Animated.View>
        </View>
      </Animated.View>

      <Animated.View style={{ marginLeft: 8, transform: [{ scale: submitScale }] }}>
        <TouchableOpacity
          onPress={onSubmit}
          onLongPress={scheduleEnabled ? openSchedulePicker : undefined}
          delayLongPress={400}
          onPressIn={handlePressInSubmit}
          onPressOut={handlePressOutSubmit}
          disabled={isSearching}
          accessibilityRole="button"
          accessibilityLabel={hasContent ? 'Send message' : 'Record voice message'}
          accessibilityHint={scheduleEnabled ? 'Long press to schedule this message' : undefined}
          activeOpacity={0.85}
          style={{
            width: 52,
            height: 52,
            borderRadius: 26,
            backgroundColor: ((!text.trim() && !pendingMedia) || isSearching)
              ? (chatColor || 'rgba(3,176,162,0.5)')
              : (chatColor || '#03b0a2'),
            alignItems: 'center',
            justifyContent: 'center',
            opacity: 1,
            shadowColor: chatColor || '#03b0a2',
            shadowOffset: { width: 0, height: 6 },
            shadowOpacity: 0.42,
            shadowRadius: 10,
            elevation: 8,
          }}
        >
          <Animated.View
            style={{
              position: 'absolute',
              opacity: sendAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
              transform: [{ scale: sendAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 0.9] }) }],
            }}
          >
            <Ionicons name="mic" size={24} color={sendIconColor} />
          </Animated.View>

          <Animated.View
            style={{
              position: 'absolute',
              opacity: sendAnim,
              transform: [{ scale: sendAnim }],
            }}
          >
            <Ionicons name="send" size={21} color={sendIconColor} />
          </Animated.View>
        </TouchableOpacity>
      </Animated.View>
      </View>

      {/* Schedule Time Picker */}
      <ScheduleTimePicker
        visible={showSchedulePicker}
        onClose={() => setShowSchedulePicker(false)}
        onSchedule={(isoTime) => {
          setShowSchedulePicker(false);
          if (onSchedule) onSchedule(isoTime);
        }}
        theme={theme}
      />
    </View>
  );
}));

// ── Swipe-to-reply wrapper (proper component so hooks work) ──
const SWIPE_THRESHOLD = 60;
const SwipeReplyRow = React.memo(function SwipeReplyRow({ isMyMessage, disabled, onReply, children }) {
  const translateX = useRef(new Animated.Value(0)).current;
  const panResponder = useRef(PanResponder.create({
    onMoveShouldSetPanResponder: (_, gs) => {
      if (disabled) return false;
      const isHorizontal = Math.abs(gs.dx) > Math.abs(gs.dy) && Math.abs(gs.dx) > 10;
      if (!isHorizontal) return false;
      return isMyMessage ? gs.dx < -10 : gs.dx > 10;
    },
    onPanResponderMove: (_, gs) => {
      const dx = isMyMessage
        ? Math.min(0, Math.max(gs.dx, -SWIPE_THRESHOLD - 20))
        : Math.max(0, Math.min(gs.dx, SWIPE_THRESHOLD + 20));
      translateX.setValue(dx);
    },
    onPanResponderRelease: (_, gs) => {
      const triggered = isMyMessage ? gs.dx < -SWIPE_THRESHOLD : gs.dx > SWIPE_THRESHOLD;
      if (triggered && onReply) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        onReply();
      }
      Animated.timing(translateX, { toValue: 0, duration: 120, useNativeDriver: true }).start();
    },
    onPanResponderTerminate: () => {
      Animated.timing(translateX, { toValue: 0, duration: 120, useNativeDriver: true }).start();
    },
  })).current;

  return (
    <Animated.View {...panResponder.panHandlers} style={{ transform: [{ translateX }] }}>
      {children}
    </Animated.View>
  );
});

// Deterministic pseudo-waveform bar heights (0.15..1) from a stable seed string
// (the message id) so the bars look identical on every render and across the two
// participants, without needing real amplitude data. Envelope keeps the middle
// bars a touch taller for a natural WhatsApp voice-note shape.
const makeWaveBars = (seed, count) => {
  let h = 2166136261;
  const s = String(seed || 'a');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let x = (h >>> 0) || 1;
  const bars = [];
  for (let i = 0; i < count; i++) {
    x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
    const r = (x % 1000) / 1000; // 0..1
    const env = Math.sin((i / Math.max(1, count - 1)) * Math.PI); // taller mid
    const v = 0.2 + r * 0.8 * (0.45 + 0.55 * env);
    bars.push(Math.max(0.15, Math.min(1, v)));
  }
  return bars;
};

// ── WhatsApp-style seekable voice-note waveform ──
const AudioSeekBar = React.memo(function AudioSeekBar({
  isThisPlaying, isDownloading, totalMs, seekRatio, progress,
  trackBg, trackFill, subColor, posLabel, durLabel, dlStatus, onSeek, seedKey,
}) {
  const widthRef = useRef(0);
  const canSeekRef = useRef(false);
  const onSeekRef = useRef(onSeek);
  const totalMsRef = useRef(totalMs);
  const draggingRef = useRef(false);

  const [trackW, setTrackW] = useState(0);
  const [displayRatio, setDisplayRatio] = useState(0);
  const [dragLabel, setDragLabel] = useState(null);

  const canSeek = isThisPlaying && totalMs > 0;
  canSeekRef.current = canSeek;
  onSeekRef.current = onSeek;
  totalMsRef.current = totalMs;

  // Follow playback position when the user isn't actively scrubbing. Guard with
  // a functional equality bail so an unchanged ratio never triggers a redundant
  // re-render (prevents any setState feedback loop).
  useEffect(() => {
    if (draggingRef.current) return;
    setDisplayRatio((prev) => (prev === seekRatio ? prev : seekRatio));
  }, [seekRatio]);

  const BAR_W = 2.6;
  const BAR_GAP = 2;
  const BAR_MAX_H = 22;
  const barCount = Math.max(14, Math.floor((trackW || 150) / (BAR_W + BAR_GAP)));
  const bars = useMemo(() => makeWaveBars(seedKey, barCount), [seedKey, barCount]);

  const ratioFromX = (x) => Math.min(1, Math.max(0, x / (widthRef.current || 1)));
  const formatMsLabel = (ms) => {
    const s = Math.floor((ms || 0) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => canSeekRef.current,
    onMoveShouldSetPanResponder: (_, gs) => canSeekRef.current && Math.abs(gs.dx) > 1,
    onPanResponderGrant: (evt) => {
      if (!canSeekRef.current) return;
      draggingRef.current = true;
      const r = ratioFromX(evt.nativeEvent.locationX);
      setDisplayRatio(r);
      setDragLabel(formatMsLabel(r * totalMsRef.current));
    },
    onPanResponderMove: (evt) => {
      if (!draggingRef.current) return;
      const r = ratioFromX(evt.nativeEvent.locationX);
      setDisplayRatio(r);
      setDragLabel(formatMsLabel(r * totalMsRef.current));
    },
    onPanResponderRelease: (evt) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      const r = ratioFromX(evt.nativeEvent.locationX);
      setDisplayRatio(r);
      setDragLabel(null);
      onSeekRef.current?.(r);
    },
    onPanResponderTerminate: () => {
      draggingRef.current = false;
      setDragLabel(null);
    },
  }), []);

  // While downloading, fill the bars to the download progress; otherwise to the
  // playback / scrub position.
  const fillRatio = isDownloading ? Math.max(0, Math.min(1, progress || 0)) : displayRatio;
  const showThumb = canSeek || (isThisPlaying && displayRatio > 0);
  const shownPosLabel = dragLabel !== null
    ? dragLabel
    : (isThisPlaying ? posLabel : durLabel);

  return (
    <View style={{ flex: 1, marginLeft: 10 }}>
      <View
        onLayout={(e) => {
          const w = Math.round(e.nativeEvent.layout.width);
          widthRef.current = w;
          // Integer + functional bail: identical/near-identical layout widths
          // never cause a re-render, so bar-count churn can't feed back a loop.
          setTrackW((prev) => (prev === w ? prev : w));
        }}
        {...panResponder.panHandlers}
        style={{ height: 30, justifyContent: 'center' }}
      >
        {/* Waveform bars */}
        <View style={{ flexDirection: 'row', alignItems: 'center', height: BAR_MAX_H }}>
          {bars.map((bh, i) => {
            const filled = (i + 0.5) / barCount <= fillRatio;
            return (
              <View
                key={i}
                style={{
                  width: BAR_W,
                  marginRight: BAR_GAP,
                  height: Math.max(3, bh * BAR_MAX_H),
                  borderRadius: BAR_W,
                  backgroundColor: filled ? trackFill : trackBg,
                }}
              />
            );
          })}
        </View>

        {/* Playhead dot */}
        {showThumb && trackW > 0 && (
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: Math.min(trackW - 6, Math.max(-6, fillRatio * trackW - 6)),
              top: 9,
              width: 12,
              height: 12,
              borderRadius: 6,
              backgroundColor: trackFill,
              elevation: 2,
              shadowColor: '#000',
              shadowOffset: { width: 0, height: 1 },
              shadowOpacity: 0.18,
              shadowRadius: 1.5,
            }}
          />
        )}
      </View>

      {/* Single duration/elapsed label (WhatsApp shows total when idle, elapsed
          while playing). Message time + ticks come from the media time overlay. */}
      <Text style={{ color: subColor, fontSize: 11, fontFamily: 'Roboto-Regular', marginTop: 1 }}>
        {isDownloading
          ? 'Downloading…'
          : dlStatus === MEDIA_DOWNLOAD_STATUS.FAILED
            ? 'Failed'
            : shownPosLabel}
      </Text>
    </View>
  );
});

/**
 * Avatar for a shared contact — the card bubble and the detail sheet both use it.
 *
 * The person glyph is not only the "contact has no photo" case, it is also the
 * fallback for a photo that FAILS TO LOAD. Both call sites used to test
 * `image ? <Image/> : <glyph/>`, which only asks whether the URL string is
 * empty. A registered contact carries a real profileImage URL, but the
 * backend's avatar route 302s to a presigned S3 object that can be gone
 * (NoSuchKey) — so the <Image> was mounted, never painted, and left a blank
 * hole where the avatar belongs on BOTH the sender's and the receiver's copy.
 * onError is what closes that gap.
 */
const ContactAvatar = React.memo(function ContactAvatar({ uri, size, iconSize, bgColor, iconColor }) {
  const [failed, setFailed] = useState(false);
  // Every other avatar in the app normalizes through toSecureMediaUri; the
  // contact card was the one that didn't. It absolutizes relative /uploads/
  // paths, remaps a URL baked with a dev/LAN host onto the current backend,
  // and upgrades http:// to https:// — that last one matters here, because iOS
  // App Transport Security silently refuses a cleartext image while Android
  // debug loads it happily. A contact photo served over http therefore showed
  // on Android and left a hole on iOS.
  const src = uri ? toSecureMediaUri(uri) : '';

  // FlatList recycles rows, so the same mounted avatar can be handed a
  // different contact's photo — a stuck `failed` would blank a perfectly good
  // one. Reset the attempt whenever the source changes.
  useEffect(() => { setFailed(false); }, [src]);

  const radius = size / 2;
  if (!src || failed) {
    return (
      <View style={{ width: size, height: size, borderRadius: radius, backgroundColor: bgColor, alignItems: 'center', justifyContent: 'center' }}>
        <Ionicons name="person" size={iconSize} color={iconColor} />
      </View>
    );
  }
  return (
    <AppImage
      source={{ uri: src }}
      style={{ width: size, height: size, borderRadius: radius }}
      onError={() => setFailed(true)}
    />
  );
});

const ContactDetailSheet = React.memo(function ContactDetailSheet({ data, theme, isDarkMode, onClose, onMessageContact }) {
  if (!data) return null;

  const {
    fullName = 'Contact',
    contactName,
    profileImage = '',
    avatar = '',
    countryCode = '',
    mobileNumber = '',
    phoneNumber,
    isRegistered = false,
    userId = null,
  } = data;

  const name = fullName || contactName || 'Contact';
  const image = profileImage || avatar || '';
  const phone = String(mobileNumber || phoneNumber || '').trim();
  // A shared contact sometimes carries the country code already baked into the
  // number ("+917065…") — prepending countryCode again rendered garbage like
  // "+917 065217946". Only prefix when the number doesn't already have one.
  const hasBakedCode = phone.startsWith('+');
  const displayPhone = !hasBakedCode && countryCode ? `${countryCode} ${phone}` : phone;
  const fullPhone = !hasBakedCode && countryCode ? `${countryCode}${phone}` : phone;

  // Theme tokens ONLY — the old hardcoded palette (#000 page + #1a2b3c
  // blue-gray cards) clashed with the app's WhatsApp-dark theme and left a
  // black void under the content.
  const bgColor = theme.colors.surface;
  const cardBg = theme.colors.cardBackground;
  const textColor = theme.colors.primaryTextColor;
  const subColor = theme.colors.secondaryTextColor;
  const accentColor = theme.colors.themeColor || '#03b0a2';
  const borderColor = theme.colors.borderColor;

  const saveContactToDevice = () => {
    Alert.alert(
      'Save Contact',
      `Do you want to save ${name} to your contacts?`,
      [
        {
          text: 'Cancel',
          style: 'cancel',
        },
        {
          text: 'OK',
          onPress: async () => {
            // Permission dialog can background the app — don't re-trigger the lock.
            suspendAppLock();
            try {
              let perm = await Contacts.getPermissionsAsync();
              if (perm.status !== 'granted') {
                perm = await Contacts.requestPermissionsAsync();
                if (perm.status !== 'granted') return;
              }
              await Contacts.addContactAsync({
                firstName: name,
                phoneNumbers: [{ label: 'mobile', number: fullPhone }],
              });
              Alert.alert('Saved', `${name} has been saved to your contacts.`);
            } catch (error) {
              console.error('save contact error', error);
              Alert.alert('Error', 'Unable to save contact.');
            } finally {
              resumeAppLock();
            }
          },
        },
      ],
      { cancelable: true }
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: bgColor }}>
      {/* Header */}
      <View style={{ backgroundColor: cardBg, paddingTop: Platform.OS === 'ios' ? 65 : 60, paddingBottom: 20, alignItems: 'center', borderBottomWidth: 0.5, borderBottomColor: borderColor }}>
        <Pressable onPress={onClose} style={{ position: 'absolute', top: Platform.OS === 'ios' ? 60 : 50, left: 16 }}>
          <Ionicons name="arrow-back" size={24} color={accentColor} />
        </Pressable>

        <ContactAvatar
          uri={image}
          size={80}
          iconSize={40}
          bgColor={accentColor + '20'}
          iconColor={accentColor}
        />
        <Text style={{ fontSize: 20, color: textColor, fontFamily: 'Roboto-SemiBold', marginTop: 12 }}>{name}</Text>
        {isRegistered && (
          <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 4 }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.themeColor, marginRight: 6 }} />
            <Text style={{ fontSize: 13, color: theme.colors.themeColor, fontFamily: 'Roboto-Medium' }}>On TalksTry</Text>
          </View>
        )}

        {/* Action buttons row */}
        <View style={{ flexDirection: 'row', marginTop: 18, gap: 24 }}>
          <Pressable
            onPress={() => Linking.openURL(`tel:${fullPhone}`).catch(() => {})}
            style={{ alignItems: 'center' }}
          >
            <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: accentColor + '20', alignItems: 'center', justifyContent: 'center' }}>
              <Ionicons name="call" size={20} color={accentColor} />
            </View>
            <Text style={{ fontSize: 11, color: subColor, fontFamily: 'Roboto-Medium', marginTop: 4 }}>Call</Text>
          </Pressable>
          {isRegistered && userId ? (
            <Pressable
              onPress={() => { onClose(); onMessageContact?.(userId, name, image); }}
              style={{ alignItems: 'center' }}
            >
              <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: accentColor + '20', alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="chatbubble" size={20} color={accentColor} />
              </View>
              <Text style={{ fontSize: 11, color: subColor, fontFamily: 'Roboto-Medium', marginTop: 4 }}>Message</Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={() => Linking.openURL(`sms:${fullPhone}`).catch(() => {})}
              style={{ alignItems: 'center' }}
            >
              <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: accentColor + '20', alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="chatbubble" size={20} color={accentColor} />
              </View>
              <Text style={{ fontSize: 11, color: subColor, fontFamily: 'Roboto-Medium', marginTop: 4 }}>SMS</Text>
            </Pressable>
          )}
          <Pressable
            onPress={saveContactToDevice}
            style={{ alignItems: 'center' }}
          >
            <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: accentColor + '20', alignItems: 'center', justifyContent: 'center' }}>
              <Ionicons name="person-add" size={20} color={accentColor} />
            </View>
            <Text style={{ fontSize: 11, color: subColor, fontFamily: 'Roboto-Medium', marginTop: 4 }}>Save</Text>
          </Pressable>
        </View>
      </View>

      {/* Phone number detail */}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 40 }}>
        <View style={{ backgroundColor: cardBg, marginTop: 12, marginHorizontal: 12, borderRadius: 14, borderWidth: 0.5, borderColor, overflow: 'hidden' }}>
          <Pressable
            onPress={() => Linking.openURL(`tel:${fullPhone}`).catch(() => {})}
            style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 13, paddingHorizontal: 12 }}
          >
            <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: accentColor + '15', alignItems: 'center', justifyContent: 'center', marginRight: 12 }}>
              <Ionicons name="call-outline" size={18} color={accentColor} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 10, color: subColor, fontFamily: 'Roboto-Regular', textTransform: 'uppercase', letterSpacing: 0.5 }}>Mobile</Text>
              <Text style={{ fontSize: 14, color: textColor, fontFamily: 'Roboto-Medium', marginTop: 1 }} selectable>{displayPhone}</Text>
            </View>
            <Ionicons name="call" size={20} color={accentColor} style={{ marginLeft: 8 }} />
          </Pressable>
        </View>
      </ScrollView>
    </View>
  );
});

// ─── Chat menu sheet — polished bottom sheet item ──────────────────────
// A single tappable row inside the redesigned 3-dot menu. Uses a tinted
// circular icon + label (+ optional sublabel) to match the production design
// vocabulary already established by the ChatList action sheet.
// One row of the 3-dot dropdown: an icon on a neutral disc, then the label. The
// `icon`/`iconLib` props were already being passed at every call site but the old
// text-only row silently dropped them, which is why the menu read as a flat wall
// of words.
const MENU_ICON_LIBS = { Ionicons, MaterialCommunityIcons, MaterialIcons, FontAwesome6 };

const ChatMenuItem = ({
  label, sublabel, onPress, theme, isDark = false, isDanger = false,
  icon, iconLib = 'Ionicons',
}) => {
  const Icon = MENU_ICON_LIBS[iconLib] || Ionicons;
  // The glyph follows the theme's ink — white on the dark surface, near-black on
  // the light one — instead of a per-item accent colour, so the four rows read as
  // one list. Destructive rows are the single exception: those stay red, matching
  // their label.
  const glyph = isDanger ? '#E06A6A' : (isDark ? '#FFFFFF' : '#0B141A');
  const disc = isDanger
    ? '#E06A6A1F'
    : (isDark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.06)');
  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.65} style={chatMenuStyles.menuItem} accessibilityRole="menuitem" accessibilityLabel={label}>
      {icon ? (
        <View style={[chatMenuStyles.menuItemIcon, { backgroundColor: disc }]}>
          <Icon name={icon} size={17} color={glyph} />
        </View>
      ) : null}
      {/* No flex:1 — the card is content-sized, so a stretching child would
          fight the measurement and could collapse the label to nothing. */}
      <View style={chatMenuStyles.menuItemTextWrap}>
        <Text style={[chatMenuStyles.menuItemLabel, { color: isDanger ? '#E06A6A' : theme.colors.primaryTextColor }]}>
          {label}
        </Text>
        {sublabel ? (
          <Text style={[chatMenuStyles.menuItemSub, { color: theme.colors.placeHolderTextColor }]}>
            {sublabel}
          </Text>
        ) : null}
      </View>
    </TouchableOpacity>
  );
};

// Received-media privacy gate: see components/BlurGateImage.jsx — a constant
// heavy blur layer cross-faded out by real download progress (a DYNAMIC
// blurRadius re-blurs the bitmap every tick and visibly blinks; opacity on the
// native driver glides). Sender's own and downloaded media render ungated.

// WhatsApp-style failed-transfer RETRY affordance (uploads + downloads): a
// white ↻ on a dark disc with a brand-teal ring. Tap re-runs the failed
// upload (retryFailedMediaMessage via resendMessage) or re-enqueues the
// download. Paused transfers are NOT failed — they keep their ▶ ring.
const retryStyles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.25)',
  },
  center: {
    alignItems: 'center',
  },
  disc: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderWidth: 2,
    borderColor: '#03b0a2',
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    marginTop: 6,
    color: '#fff',
    fontSize: 10,
    fontFamily: 'Roboto-Medium',
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 3,
    overflow: 'hidden',
  },
});

// Receiver "File unavailable" state (server-confirmed: SQLite V18
// media_status = 'unavailable'). Replaces the download button — there is
// nothing to download — and names the reason.
const unavailableStyles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  disc: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  card: {
    marginTop: 6,
    backgroundColor: 'rgba(0,0,0,0.6)',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 5,
    alignItems: 'center',
  },
  title: {
    color: '#fff',
    fontSize: 12,
    fontFamily: 'Roboto-Medium',
  },
  reason: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 10,
    marginTop: 2,
    textAlign: 'center',
  },
  fileLine: {
    fontSize: 11,
    marginTop: 3,
    color: '#D97706',
  },
});

const chatMenuStyles = StyleSheet.create({
  // Popover container — fills the screen so taps outside dismiss
  // Tap-catcher + scrim (its colour is theme-dependent, applied at the call
  // site). Without a scrim the card had nothing to sit against and read as text
  // floating on the conversation.
  popoverRoot: {
    flex: 1,
  },
  // The dropdown card itself — anchored near the top-right where the 3-dot
  // button lives. Compact width, soft elevation, hairline border for a
  // premium feel in both light and dark themes.
  popoverCard: {
    position: 'absolute',
    top: Platform.select({ ios: 92, android: 80 }),
    right: 10,
    // Size to content — no fixed width. minWidth keeps short labels readable;
    // maxWidth caps a long label from stretching across the screen.
    // Sized to its content: the card is as wide as its longest label needs.
    // minWidth keeps a short-label menu from collapsing to a sliver, maxWidth
    // stops a long one from stretching across the screen.
    minWidth: 190,
    maxWidth: 280,
    borderRadius: 18,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.22,
    shadowRadius: 22,
    elevation: 18,
  },
  popoverDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
    marginHorizontal: 12,
  },

  // Menu item rows — icon disc + label, comfortable 44pt-plus touch target
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 12,
    marginHorizontal: 6,
  },
  menuItemIcon: {
    width: 32, height: 32, borderRadius: 11,
    alignItems: 'center', justifyContent: 'center',
  },
  menuItemTextWrap: { flexShrink: 1 },
  menuItemLabel: { fontFamily: 'Roboto-Medium', fontSize: 15, letterSpacing: 0.1 },
  menuItemSub: { fontFamily: 'Roboto-Regular', fontSize: 11.5, letterSpacing: 0.2, marginTop: 2 },

  // Confirm modal
  confirmOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
  },
  confirmCard: {
    width: '100%',
    maxWidth: 360,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 24,
    paddingHorizontal: 22,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.22,
    shadowRadius: 18,
    elevation: 14,
  },
  confirmIconWrap: {
    width: 60,
    height: 60,
    borderRadius: 20,
    backgroundColor: '#E06A6A18',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  confirmTitle: { fontFamily: 'Roboto-SemiBold', fontSize: 17, letterSpacing: 0.1, textAlign: 'center' },
  confirmSubtitle: {
    fontFamily: 'Roboto-Regular',
    fontSize: 13,
    lineHeight: 19,
    letterSpacing: 0.2,
    textAlign: 'center',
    marginTop: 8,
  },
  confirmActions: {
    flexDirection: 'row',
    width: '100%',
    gap: 10,
    marginTop: 22,
  },
  confirmCancelBtn: {
    flex: 1,
    height: 46,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmCancelText: { fontFamily: 'Roboto-SemiBold', fontSize: 14, letterSpacing: 0.2 },
  confirmDangerBtn: {
    flex: 1,
    height: 46,
    borderRadius: 14,
    backgroundColor: '#E06A6A',
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmDangerText: { fontFamily: 'Roboto-SemiBold', fontSize: 14, color: '#fff', letterSpacing: 0.2 },
});

// One message row, memoized. See renderChatsItem for why this exists.
const MessageRow = React.memo(
  function MessageRow({ renderBody, msg, index }) {
    return renderBody({ item: msg, index });
  },
  // `index` is deliberately NOT compared. Inserting a message shifts every
  // row's index by one, which re-rendered all ~78 rows on each send (the
  // single largest stall). The body only uses index to find the neighbour
  // above it (grouping + date badge) — that neighbour is compared as `older`.
  (a, b) => a.renderBody === b.renderBody
    && a.msg === b.msg
    && a.older === b.older
    && a.extra === b.extra
    && a.ctx === b.ctx
    && a.live === b.live
    && a.lineCount === b.lineCount,
);

const GONE_MEDIA_KEY = 'media_deleted_from_device_v1';
// mediaKey → Photos/gallery asset id of the copy the user saved from the chat.
const GALLERY_ASSETS_KEY = 'media_gallery_assets_v1';

export default function ChatScreen({ navigation, route }) {
  // Reporting state
  const [reportModalVisible, setReportModalVisible] = useState(false);
  // Status-reply quote whose status can't be opened (expired / deleted / fetch
  // failed) → "Status Expired" dialog instead of a black viewer.
  const [statusUnavailable, setStatusUnavailable] = useState(null);
  // Media that can't be opened/fetched (file deleted from the device and the
  // server copy can't be downloaded, or the download failed) → one
  // "Couldn't download" dialog. Raised from anywhere via utils/mediaUnavailableBus.
  // Holds the raise info (or false). A server-confirmed reason
  // (info.unavailableReason) shows "File unavailable" + the reason line.
  const [mediaUnavailable, setMediaUnavailable] = useState(false);
  useEffect(() => subscribeMediaUnavailable((info) => setMediaUnavailable(info || {})), []);

  // Media the USER deleted from the device/gallery (WhatsApp behaviour): the
  // bubble falls back to the blurred "download" state, and tapping download
  // shows "Couldn't download". Keyed by media key, persisted so it survives a
  // restart (the message row still carries its old "downloaded" flags).
  const [goneMedia, setGoneMedia] = useState({});
  useEffect(() => {
    AsyncStorage.getItem(GONE_MEDIA_KEY)
      .then((raw) => { const o = raw ? JSON.parse(raw) : null; if (o && typeof o === 'object') setGoneMedia(o); })
      .catch(() => {});
  }, []);
  const markMediaGone = useCallback((keys) => {
    const list = (keys || []).filter(Boolean);
    if (!list.length) return;
    setGoneMedia((prev) => {
      if (list.every((k) => prev[k])) return prev;
      const next = { ...prev };
      list.forEach((k) => { next[k] = Date.now(); });
      AsyncStorage.setItem(GONE_MEDIA_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, []);
  // The file is back on this device (re-downloaded) → un-blur the bubble.
  const unmarkMediaGone = useCallback((keys) => {
    const list = (keys || []).filter(Boolean);
    if (!list.length) return;
    setGoneMedia((prev) => {
      if (!list.some((k) => prev[k])) return prev;
      const next = { ...prev };
      list.forEach((k) => { delete next[k]; });
      AsyncStorage.setItem(GONE_MEDIA_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, []);

  // Render-time check of the files the bubbles believe they have: storedPath → the path where the
  // file really is right now (re-based onto the current app container), or null when it is gone.
  // `undefined` = not checked yet (trusted meanwhile, so a downloaded file never flashes a button).
  // Asked once per path, batched per message-list change — no timers, no polling.
  const [mediaPathCheck, setMediaPathCheck] = useState({});
  const mediaPathAskedRef = useRef(new Set());

  // iOS keeps chat media in the app sandbox, separate from Photos — so a
  // photo the user saved ("download" in the viewer) and then deleted in
  // Photos never reached the chat. Remember the saved asset; when it is gone
  // from Photos/gallery, the chat copy counts as deleted too (blurred bubble +
  // "Couldn't download"), same as Android's shared folder.
  const galleryAssetsRef = useRef({});
  useEffect(() => {
    AsyncStorage.getItem(GALLERY_ASSETS_KEY)
      .then((raw) => { const o = raw ? JSON.parse(raw) : null; if (o && typeof o === 'object') galleryAssetsRef.current = o; })
      .catch(() => {});
  }, []);
  const rememberGalleryAsset = useCallback((msg, asset) => {
    const id = asset?.id ? String(asset.id) : null;
    const key = normalizeId(msg?.serverMessageId) || normalizeId(msg?.id) || getMessageKey(msg);
    if (!id || !key) return;
    galleryAssetsRef.current = { ...galleryAssetsRef.current, [key]: id };
    AsyncStorage.setItem(GALLERY_ASSETS_KEY, JSON.stringify(galleryAssetsRef.current)).catch(() => {});
  }, []);
  const [reportPayload, setReportPayload] = useState({});
  // Tracks media whose local downloaded file failed to render, so we fall back
  // to the remote https URL (keyed by message key).
  const [failedLocalMedia, setFailedLocalMedia] = useState({});
  const [replyHighlightId, setReplyHighlightId] = useState(null);
  const replyHighlightTimer = useRef(null);
  const [reportAnalytics, setReportAnalytics] = useState({
    report_opened: () => {/* analytics event */},
    report_submitted: () => {/* analytics event */},
    report_failed: () => {/* analytics event */},
  });

  // Open report modal for message (uses chatDataRef to avoid TDZ on web)
  const chatDataRef = useRef(null);
  const handleReportMessage = useCallback((msg) => {
    const cd = chatDataRef.current;
    setReportPayload({
      reportType: 'message',
      chatId: cd?.chatId || cd?._id || route?.params?.chatId,
      messageId: msg.id || msg.serverMessageId || msg.tempId,
      reportedUserId: msg.senderId,
    });
    setReportModalVisible(true);
  }, [route]);

  // Open report modal for chat
  const handleReportChat = useCallback(() => {
    const cd = chatDataRef.current;
    setReportPayload({
      reportType: 'chat',
      chatId: cd?.chatId || cd?._id || route?.params?.chatId,
      reportedUserId: cd?.peerUser?._id || cd?.peerUser?.userId,
    });
    setReportModalVisible(true);
  }, [route]);

  // Add report chat option to menu
  const handleMenuReportChat = () => {
    setShowMenu(false);
    handleReportChat();
  };

  // Tap the status-reply preview pill in a chat bubble → open the StatusViewer
  // for that owner when the status is still live. If it isn't (expired after
  // 24h, deleted, or the fetch failed) show the StatusUnavailableModal dialog.
  const handleOpenStatusFromChat = useCallback(async (statusRef, statusPreview) => {
    // The status itself can't be opened. Opening the viewer on the snapshot
    // showed a BLACK screen (its presigned link is long expired) that then
    // auto-closed — show a "Status Expired" dialog instead.
    // `expired`: 24h passed or the server no longer has it; false = fetch error.
    const showUnavailable = (expired) => {
      const created = Date.parse(statusPreview?.createdAt || '');
      const pastTtl = Number.isFinite(created) && Date.now() - created > 24 * 60 * 60 * 1000;
      setStatusUnavailable({ expired: expired || pastTtl });
    };

    try {
      const resp = await statusServices.getStatusById(statusRef);
      const live = resp?.data?.status || resp?.data;

      if (live && (live._id || live.id)) {
        const ownerIdStr = String(live.ownerId?._id || live.ownerId || statusPreview?.ownerId || '');
        const isMine     = currentUserId && String(currentUserId) === ownerIdStr;
        // Prefer the saved contact name; fall back to live profile name, then
        // the snapshot's server name. Phone number is used if none are saved.
        const liveName = isMine
          ? (live.ownerId?.fullName || 'You')
          : resolveContactName(
              ownerIdStr,
              live.ownerId?.fullName || statusPreview?.ownerName,
              live.ownerId?.mobile?.number || statusPreview?.ownerPhone
            );
        navigation.navigate('StatusViewer', {
          statuses:  [live],
          startIndex: 0,
          isMine,
          userName:  liveName,
          userImage: live.ownerId?.profileImage || '',
          userId:    ownerIdStr,
        });
        return;
      }

      // Live fetch returned null/empty (expired, deleted, hidden).
      showUnavailable(true);
    } catch {
      showUnavailable(false);
    }
  }, [navigation, currentUserId, resolveContactName]);

  const { theme, chatColor, isDarkMode } = useTheme();
  // Outgoing-bubble palette derived from the user's chatColor so text/meta
  // stay readable even when a LIGHT accent is selected (was hardcoded #E9EDEF).
  const sentBubbleBg = sentBubbleBgFor(chatColor, theme);
  // Ink / meta / ticks / links on the outgoing bubble, all derived from the
  // bubble colour (contrast-checked) — memoised per (bubble, theme).
  const outPal = outgoingPaletteFor(sentBubbleBg, theme);
  const sentBubbleText = outPal.text;
  const sentBubbleMeta = outPal.meta;
  const tickColors = outPal.tick;
  const { width: winW } = useWindowDimensions();
  const MAX_MEDIA_BUBBLE_WIDTH = Math.floor(Math.min(winW * 0.68, MEDIA_BUBBLE_MAX_PX));
  // Reduced motion: read once + follow changes (only gates optional springs).
  const [reduceMotion, setReduceMotion] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled?.().then((v) => { if (alive) setReduceMotion(!!v); }).catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', (v) => setReduceMotion(!!v));
    return () => { alive = false; sub?.remove?.(); };
  }, []);
  const { isConnected, networkType } = useNetwork();
  // Reader's app language. Only the message BODY is translated (see the
  // translation state + effect below); the rest of this screen stays untouched.
  // `languageReady` is false until the saved preference has been read back —
  // translating before that runs the whole pass as English.
  const { language, ready: languageReady, hasPreference: hasLanguagePreference } = useLanguage();
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  // Frame-synced keyboard height from react-native-keyboard-controller. Tracks the
  // native keyboard 1:1 on iOS + Android (60fps, no jump). `height` is negative
  // while the keyboard is up; we subtract the bottom inset so the input sits flush
  // against the keyboard (no nav-bar gap). Clamped at 0 so resting layout is unchanged.
  const { height: kbHeightSV } = useReanimatedKeyboardAnimation();
  const insets = useSafeAreaInsets();
  // How much of the attachment sheet is currently on screen. AttachmentSheet
  // writes it every frame and the chat content pads by it, so the composer
  // rides up above the sheet exactly the way it rides above the keyboard.
  // Clamped by the sheet to its half-state height — see components/AttachmentSheet.
  const attachLift = useSharedValue(0);
  // The sheet is an in-screen overlay, not a Modal, so it sizes itself against
  // the screen's own box. RootNavigator's SafeAreaView has already applied both
  // insets to that box, which is why nothing is subtracted here.
  const [screenHeight, setScreenHeight] = useState(0);

  const rootKeyboardStyle = useAnimatedStyle(() => ({
    // Keyboard and attachment sheet are never up at the same time (the
    // paperclip dismisses the keyboard first), but they share one padding so
    // whichever is open lifts the composer by exactly its own height.
    paddingBottom: Math.max(0, Math.abs(kbHeightSV.value) - insets.bottom) + attachLift.value,
  }), [insets.bottom]);
  const [isAtTop, setIsAtTop] = useState(false);
  const [isAtLatest, setIsAtLatest] = useState(true);
  // FOCUS WINDOW. Jumping to a row ~1000+ rows back used to take 10–40 s: with
  // no getItemLayout a FlatList's content only reaches its highest MEASURED
  // row, so every jump could advance just one render window. Instead the list
  // shows `messages` from this anchor row (a few rows newer than the target)
  // down to the oldest: the target lands within the first screens. `messages`
  // itself stays whole and live. Scrolling toward the newest grows the window
  // (maintainVisibleContentPosition keeps the view still); "scroll to latest"
  // or sending a message drops it.
  const [focusAnchorId, setFocusAnchorId] = useState(null);
  const focusAnchorRef = useRef(null);
  focusAnchorRef.current = focusAnchorId;
  const expandFocusRef = useRef(null);
  // The window grows only after the USER scrolls: onStartReached / offset 0
  // also fire while the jump itself is settling, which used to grow it back
  // to hundreds of rows before the target was reached.
  const focusUserScrolledRef = useRef(false);
  // One growth step at a time: the next waits until maintainVisibleContentPosition
  // has shifted the view away from the edge (or a timeout) — back-to-back
  // prepends during one fling used to jump the view forward.
  const focusExpandPendingRef = useRef(0);
  const [showSearchBar, setShowSearchBar] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  // Manual "load older messages" spinner for the 3-dots menu action.
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  // WhatsApp-style dropdown — pop-in from the top-right corner via combined
  // scale + opacity. Origin is set so the transform appears to grow out of
  // the 3-dot button rather than from the center.
  const menuScaleAnim = useRef(new Animated.Value(0.85)).current;
  const menuOpacityAnim = useRef(new Animated.Value(0)).current;
  // Clear-chat confirmation modal (delete for me)
  const [clearChatModalVisible, setClearChatModalVisible] = useState(false);
  const [isClearingChat, setIsClearingChat] = useState(false);
  // Delete-for-everyone confirmation modal (soft-deletes the chat on both sides)
  const [deleteEveryoneModalVisible, setDeleteEveryoneModalVisible] = useState(false);
  const [isDeletingEveryone, setIsDeletingEveryone] = useState(false);
  // Draggable peer-details bottom sheet (opened by tapping the header avatar)
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [newMessagesCount, setNewMessagesCount] = useState(0);
  const [showEmojiPanel, setShowEmojiPanel] = useState(false);
  const [activeEmojiSection, setActiveEmojiSection] = useState('recent');
  const [recentEmojis, setRecentEmojis] = useState(['😀', '😂', '❤️', '👍', '🔥', '🙏']);
  const [expandedRichMessages, setExpandedRichMessages] = useState({});
  const [richMessageLineCounts, setRichMessageLineCounts] = useState({});
  // Read through a ref by the row renderer so a freshly measured line count
  // doesn't rebuild renderChatsItem (which re-rendered EVERY row, twice per
  // sent message). Each row gets its own count as a MessageRow prop instead.
  const richMessageLineCountsRef = useRef(richMessageLineCounts);
  richMessageLineCountsRef.current = richMessageLineCounts;
  // Every measured count, including the ones that never reach state (below).
  const measuredLineCountsRef = useRef({});

  /* ── Chat message translation ──────────────────────────────────────────────
     Translations live HERE, above the bubble, on purpose.

     Rendering a translated <Text> inside the bubble re-renders only that
     descendant, so the bubble's own measured box stays stale: a wider
     translation wrapped to a second line that the 1-line-tall bubble then
     CLIPPED ("क्या हुआ" showing as just "क्या"). Keeping the text in list-level
     state means renderChatsItem re-renders the whole row with the final string,
     so width and height are measured together.

     Keyed by `${messageKey}::${language}`, NOT by messageKey alone, and never
     cleared on a language switch. Switching hi → en → hi therefore restores the
     Hindi text instantly from state — no refetch, no flicker, and no dependence
     on the network still being reachable. Wiping the map on every switch is
     what made the second switch back come up empty.

     msg.text is never overwritten — this is display only. */
  const [messageTranslations, setMessageTranslations] = useState({});
  // Slots (`${messageKey}::${language}`) the engine said need no translation —
  // empty text, same language, or already in the reader's script. Recorded only
  // AFTER a definitive answer, so a failed request is never mistaken for one.
  const translationSkipRef = useRef(new Set());
  // Slots with a request in flight right now (prevents duplicate calls).
  const translationInflightRef = useRef(new Set());
  // Slot → failed attempts. Failures stay retryable, but not forever.
  const translationFailRef = useRef(new Map());
  // A translation result may only be dropped when the SCREEN is gone or the
  // reader switched language — never because `messages` changed. See the
  // translate effect below for why that distinction matters.
  const translationMountedRef = useRef(true);
  const translationLanguageRef = useRef(language);
  // Bumped by the retry timer below. A translation that failed (offline, or the
  // free endpoint rate-limiting us) used to stay English forever: nothing
  // re-ran the effect once the network recovered, because `messages` and
  // `language` had not changed. This tick is that missing trigger.
  const [translationRetryTick, setTranslationRetryTick] = useState(0);
  const translationRetryTimerRef = useRef(null);
  /**
   * Placeholder bookkeeping (see the `translatingKeys` memo further down).
   *
   * `translationHoldRef` is slot → the moment its loader must give up and let
   * the original text through, so a message is never stuck behind a spinner.
   * The tick is what makes the memo re-run for changes that live in REFS and
   * therefore re-render nothing on their own: a deadline expiring, and a
   * message coming back as "nothing to translate" (which lands in
   * translationSkipRef). Without the second one a same-language message would
   * sit under a loader for the full deadline for no reason at all.
   */
  const translationHoldRef = useRef(new Map());   // messageKey::lang → deadline ms
  const holdTimerRef = useRef(null);
  const [translationHoldTick, setTranslationHoldTick] = useState(0);
  const [isRecordingAudio, setIsRecordingAudio] = useState(false);
  const [recordingDurationMs, setRecordingDurationMs] = useState(0);
  const audioRecordingRef = useRef(null);
  const audioDurationIntervalRef = useRef(null);
  const recPulseAnim = useRef(new Animated.Value(1)).current;
  const recSlideAnim = useRef(new Animated.Value(0)).current;
  const recBarAnim = useRef(new Animated.Value(0)).current;
  const recWaveAnims = useRef(Array.from({ length: 28 }, () => new Animated.Value(0.3))).current;
  const [playingAudioId, setPlayingAudioId] = useState(null);
  // Playback ticks live in audioPlaybackStore (not state) — see that file.
  const setAudioPlaybackStatus = audioPlaybackStore.set;
  const audioSoundRef = useRef(null);
  const previousTopMessageRef = useRef(null);
  const lastAutoScrollIdRef = useRef(null);
  const [isInputFocused, setIsInputFocused] = useState(false);
  const [contactViewer, setContactViewer] = useState({ visible: false, data: null });
  const videoRefs = useRef({});
  const mediaAnimRef = useRef({});
  const chatInputRef = useRef(null);
  const emojiPanelAnim = useRef(new Animated.Value(0)).current;
  const richParseCacheRef = useRef(new Map());
  const primeVisibleThumbnailsRef = useRef(null); // was visibleMessageKeys state (effect-only)
  const thumbnailCacheRef = useRef({});
  const thumbnailLoadInFlightRef = useRef(new Set());
  // mediaIds already asked of user/media/resolve for a missing video poster —
  // one shot per screen mount, so a null server answer can't loop requests.
  const thumbnailResolveTriedRef = useRef(new Set());
  // Freshly re-signed FULL media URLs (mediaId → url), populated when an inline
  // preview's stored signed URL renders as an error (expired 403). In-memory
  // only: one resolve attempt per media per screen mount (mediaHealTriedRef
  // guards the loop), re-derived again on the next mount if still needed.
  const resolvedFullUrlRef = useRef({});
  const mediaHealTriedRef = useRef(new Set());
  const [thumbnailCacheVersion, setThumbnailCacheVersion] = useState(0);
  const lastScrollStateRef = useRef({ isAtLatest: true, isAtTop: false, showScrollButton: false });
  const visibleMapRef = useRef({});
  const [stickyDateLabel, setStickyDateLabel] = useState('');
  const markVisibleIncomingAsReadRef = useRef(null); // was pendingVisibleReadIds state (effect-only)
  const pendingVisibleReadSignatureRef = useRef('');
  const stickyDateOpacity = useRef(new Animated.Value(0)).current;
  const stickyDateScale = useRef(new Animated.Value(0.96)).current;
  const stickyDateHideTimerRef = useRef(null);
  const isUserScrollingRef = useRef(false);
  const topVisibleIndexRef = useRef(-1);
  const scrollBtnAnim = useRef(new Animated.Value(0)).current;

  const viewabilityConfig = useRef({ 
    itemVisiblePercentThreshold: 12,
    minimumViewTime: 80
  }).current;

  const getMessageDateKey = useCallback((msg) => {
    const rawTs = msg?.timestamp || msg?.createdAt || msg?.updatedAt || msg?.date || null;
    const parsed = moment(rawTs);
    if (parsed.isValid()) return parsed.format('YYYY-MM-DD');
    if (typeof rawTs === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawTs)) return rawTs;
    return moment().format('YYYY-MM-DD');
  }, []);

  const getDateLabel = useCallback((dateKey) => {
    const today = moment().format('YYYY-MM-DD');
    const yesterday = moment().subtract(1, 'days').format('YYYY-MM-DD');
    if (dateKey === today) return 'TODAY';
    if (dateKey === yesterday) return 'YESTERDAY';
    return moment(dateKey).format('D MMMM YYYY').toUpperCase();
  }, []);

  const getFloatingDateLabel = useCallback((dateKey) => {
    const targetDate = moment(dateKey, 'YYYY-MM-DD', true);
    if (!targetDate.isValid()) return '';

    const today = moment().startOf('day');
    if (targetDate.isSame(today, 'day')) return 'Today';
    if (targetDate.isSame(moment(today).subtract(1, 'day'), 'day')) return 'Yesterday';
    return targetDate.format('D MMMM YYYY');
  }, []);

  const clearStickyDateHideTimer = useCallback(() => {
    if (stickyDateHideTimerRef.current) {
      clearTimeout(stickyDateHideTimerRef.current);
      stickyDateHideTimerRef.current = null;
    }
  }, []);

  const showStickyDateBadge = useCallback(() => {
    clearStickyDateHideTimer();
    Animated.parallel([
      Animated.timing(stickyDateOpacity, {
        toValue: 1,
        duration: 120,
        useNativeDriver: true,
      }),
      Animated.spring(stickyDateScale, {
        toValue: 1,
        damping: 20,
        stiffness: 280,
        mass: 0.7,
        useNativeDriver: true,
      }),
    ]).start();
  }, [clearStickyDateHideTimer, stickyDateOpacity, stickyDateScale]);

  const hideStickyDateBadge = useCallback((delayMs = 950) => {
    clearStickyDateHideTimer();
    stickyDateHideTimerRef.current = setTimeout(() => {
      Animated.parallel([
        Animated.timing(stickyDateOpacity, {
          toValue: 0,
          duration: 190,
          useNativeDriver: true,
        }),
        Animated.timing(stickyDateScale, {
          toValue: 0.96,
          duration: 190,
          useNativeDriver: true,
        }),
      ]).start();
    }, delayMs);
  }, [clearStickyDateHideTimer, stickyDateOpacity, stickyDateScale]);

  // Normalization functions
  const normalizeId = (value) => {
    if (value == null) return null;
    if (typeof value === "string" || typeof value === "number") return String(value);
    if (typeof value === "object") {
      const candidate = value._id || value.id || value.userId || value.$oid || null;
      return candidate == null ? null : String(candidate);
    }
    return null;
  };

  const sameId = (a, b) => {
    const left = normalizeId(a);
    const right = normalizeId(b);
    return Boolean(left && right && left === right);
  };

  const getMessageKey = (msg, index) => {
    const key = normalizeId(msg?.serverMessageId) ||
      normalizeId(msg?.id) ||
      normalizeId(msg?.tempId) ||
      normalizeId(msg?.mediaId) ||
      `${normalizeId(msg?.senderId) || "unknown"}_${Number(msg?.timestamp || 0)}`;
    return key || `msg_${index || 0}`;
  };

  const getMediaKeyCandidates = (msg) => {
    const set = new Set([
      normalizeId(msg?.mediaId),
      normalizeId(msg?.serverMessageId),
      normalizeId(msg?.id),
      normalizeId(msg?.tempId),
      getMessageKey(msg),
    ].filter(Boolean));
    return Array.from(set);
  };

  const normalizeDownloadStatus = (value) => String(value || MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED).toUpperCase();

  const getResolvedMediaId = (msg) => (
    normalizeId(msg?.mediaId) ||
    normalizeId(msg?.serverMessageId) ||
    normalizeId(msg?.id) ||
    normalizeId(msg?.tempId) ||
    getMessageKey(msg)
  );

  const isMediaType = (msg) => {
    const t = String(msg?.type || msg?.mediaType || msg?.messageType || '').toLowerCase();
    return ['image', 'photo', 'video', 'audio', 'file', 'document'].includes(t);
  };

  const formatBytes = (bytes) => {
    const value = Number(bytes || 0);
    if (!Number.isFinite(value) || value <= 0) return 'Unknown size';
    if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${value} B`;
  };

  const resolveMediaInfo = (msg) => {
    const mediaMeta = msg?.mediaMeta || msg?.payload?.mediaMeta || {};
    const mediaWidth = Number(mediaMeta?.width || msg?.mediaWidth || msg?.width || 0);
    const mediaHeight = Number(mediaMeta?.height || msg?.mediaHeight || msg?.height || 0);
    const mediaSize = Number(mediaMeta?.fileSize || msg?.mediaSize || msg?.fileSize || msg?.sizeAfter || 0);
    const mediaType = String(msg?.type || msg?.mediaType || msg?.messageType || mediaMeta?.fileCategory || 'file').toLowerCase();
    const fileName = mediaMeta?.fileName || msg?.fileName || msg?.text || 'Media';

    return {
      mediaWidth,
      mediaHeight,
      mediaSize,
      mediaType,
      fileName,
      sizeLabel: formatBytes(mediaSize),
      typeLabel: mediaType === 'photo' ? 'image' : mediaType,
    };
  };

  const isVideoMessage = (msg) =>
    msg?.type === 'video' || msg?.mediaType === 'video' || msg?.messageType === 'video';

  // A video FILE url is not a poster — feeding an .mp4 into <Image> paints a
  // black box. Used to reject bad fallbacks/poisoned cache entries for videos.
  const isLikelyVideoFileUrl = (url) =>
    /\.(mp4|mov|m4v|webm|mkv|avi|3gp)(\?|$)/i.test(String(url || '')) ||
    /\/uploads\/chat\/video\//i.test(String(url || ''));

  const getServerThumbnailUrl = (msg) => {
    if (isVideoMessage(msg)) {
      // Own outgoing videos carry a locally extracted poster frame — it paints
      // instantly (during upload too) and never expires; prefer it.
      const localThumb = msg?.localThumbUri || msg?.payload?.localThumbUri || null;
      if (localThumb) return localThumb;
      // previewUrl included: older ingest paths stored the server thumbnail
      // only there (broadcast videos showed a blank poster without it).
      const thumb = msg?.mediaThumbnailUrl || msg?.thumbnailUrl || msg?.previewUrl || null;
      // Videos must NOT fall back to the media file itself (black box) —
      // including legacy rows whose "thumbnail" IS the video url. Legacy
      // messages without a poster get one via the mediaResolve fallback in
      // primeThumbnailCacheForMessage instead.
      return thumb && !isLikelyVideoFileUrl(thumb) ? thumb : null;
    }
    const thumb = msg?.mediaThumbnailUrl || msg?.thumbnailUrl || null;
    if (thumb) return thumb;
    return msg?.previewUrl || msg?.mediaUrl || null;
  };

  const resolveCachedThumbnailUrl = (msg) => {
    const mediaId = getResolvedMediaId(msg);
    if (!mediaId) return getServerThumbnailUrl(msg);
    return thumbnailCacheRef.current[mediaId] || getServerThumbnailUrl(msg);
  };

  const getAdaptiveMediaStyle = (msg, fallbackWidth = 200, fallbackHeight = 200) => {
    const info = resolveMediaInfo(msg);
    let width = Number(info.mediaWidth || fallbackWidth);
    let height = Number(info.mediaHeight || fallbackHeight);

    if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height)) {
      width = fallbackWidth;
      height = fallbackHeight;
    }

    const ratio = width / height;
    let finalWidth = Math.min(MAX_MEDIA_BUBBLE_WIDTH, Math.max(MIN_MEDIA_BUBBLE_WIDTH, width));
    let finalHeight = finalWidth / Math.max(0.2, ratio);

    if (finalHeight > MAX_MEDIA_BUBBLE_HEIGHT) {
      finalHeight = MAX_MEDIA_BUBBLE_HEIGHT;
      finalWidth = finalHeight * ratio;
    }

    if (finalHeight < MIN_MEDIA_BUBBLE_HEIGHT) {
      finalHeight = MIN_MEDIA_BUBBLE_HEIGHT;
      finalWidth = finalHeight * ratio;
    }

    finalWidth = Math.min(MAX_MEDIA_BUBBLE_WIDTH, Math.max(MIN_MEDIA_BUBBLE_WIDTH, finalWidth));

    return {
      width: Math.round(finalWidth),
      height: Math.round(finalHeight),
      borderRadius: 12,
      marginBottom: 2,
    };
  };

  const getMediaAnimationStyle = (messageKey, shouldAnimate) => {
    const key = String(messageKey || 'media');
    let state = mediaAnimRef.current[key];
    if (!state) {
      state = {
        opacity: new Animated.Value(1),
        scale: new Animated.Value(1),
        hasAnimated: false,
      };
      mediaAnimRef.current[key] = state;
    }

    if (shouldAnimate && !state.hasAnimated) {
      state.opacity.setValue(0);
      state.scale.setValue(0.95);
      Animated.parallel([
        Animated.timing(state.opacity, { toValue: 1, duration: 150, useNativeDriver: true }),
        Animated.timing(state.scale, { toValue: 1, duration: 150, useNativeDriver: true }),
      ]).start();
      state.hasAnimated = true;
    }

    return {
      opacity: state.opacity,
      transform: [{ scale: state.scale }],
    };
  };

  const primeThumbnailCacheForMessage = useCallback(async (msg) => {
    if (!msg || !isMediaType(msg)) return;
    const mediaId = getResolvedMediaId(msg);
    if (!mediaId) return;

    if (thumbnailCacheRef.current[mediaId]) {
      return;
    }

    if (thumbnailLoadInFlightRef.current.has(mediaId)) {
      return;
    }

    thumbnailLoadInFlightRef.current.add(mediaId);
    try {
      const isVideo = isVideoMessage(msg);
      const cached = await localStorageService.getThumbnailReference(mediaId);
      let resolved = cached?.thumbnailUrl || null;
      // Older builds cached the video FILE url as the "thumbnail" (the old
      // mediaUrl fallback) — that renders black. Treat it as a cache miss.
      if (resolved && isVideo && isLikelyVideoFileUrl(resolved)) {
        resolved = null;
      }
      if (!resolved) {
        resolved = getServerThumbnailUrl(msg);
        // Persist only server urls — a file:// poster (locally extracted video
        // frame) lives in the purgeable cache dir and must not be durably
        // referenced; the message row itself carries it while it exists.
        if (resolved && /^https?:\/\//i.test(resolved)) {
          await localStorageService.saveThumbnailReference(mediaId, resolved, resolveMediaInfo(msg).mediaType).catch(() => {});
        }
      }

      // Legacy videos: the message row (and SQLite) predates server thumbnails,
      // so no poster URL exists locally. Ask the server — resolve re-issues
      // fresh URLs AND lazily generates the missing thumbnail for old uploads.
      // Videos with the file ON DEVICE (own sends, downloaded receives): extract
      // the poster locally — instant, works offline, and covers rows whose
      // localThumbUri was lost to an ack merge / SQLite reload / old build.
      if (!resolved && isVideo) {
        const localSrc = [
          msg?.localUri,
          msg?.payload?.file?.uri,
          resolveDownloadedUri(msg),
        ].find((u) => typeof u === 'string' && /^(file|content):\/\//i.test(u));
        if (localSrc) {
          const gen = await generateLocalVideoThumbnail(localSrc).catch(() => null);
          if (gen) resolved = gen; // in-memory only — file:// never persisted
        }
      }

      if (!resolved && isVideo && !thumbnailResolveTriedRef.current.has(mediaId)) {
        thumbnailResolveTriedRef.current.add(mediaId);
        const map = await mediaResolve([mediaId]);
        const entry = map?.[mediaId];
        const item = Array.isArray(entry?.items) ? entry.items[0] : entry;
        const remoteThumb = item?.thumbnailUrl || null;
        if (remoteThumb && !isLikelyVideoFileUrl(remoteThumb)) {
          resolved = remoteThumb;
          await localStorageService.saveThumbnailReference(mediaId, resolved, 'video').catch(() => {});
        }
      }

      if (resolved) {
        thumbnailCacheRef.current[mediaId] = resolved;
        setThumbnailCacheVersion((v) => v + 1);
      }
    } finally {
      thumbnailLoadInFlightRef.current.delete(mediaId);
    }
  }, []);

  // An inline preview's stored signed URL failed to load (expired → S3 403).
  // The object still exists; only the URL died. Ask the server for a fresh one
  // via user/media/resolve and swap it in. One shot per media per mount so a
  // still-failing URL can't loop requests. Served from refs for this mount; the
  // healed URL is also written back to the SQLite row (best-effort, never for
  // view-once) so the next mount doesn't repeat the 403→resolve round-trip.
  const healExpiredMediaUrl = useCallback(async (msg) => {
    const mediaId = getResolvedMediaId(msg);
    if (!mediaId) return;
    if (mediaHealTriedRef.current.has(mediaId)) return;
    mediaHealTriedRef.current.add(mediaId);
    try {
      const map = await mediaResolve([mediaId]);
      const entry = map?.[mediaId] || map?.[String(msg?.messageId)] || null;
      const item = Array.isArray(entry?.items) ? entry.items[0] : entry;
      const freshUrl = item?.mediaUrl || item?.previewUrl || null;
      const freshThumb = item?.thumbnailUrl || null;
      if (freshThumb && !isLikelyVideoFileUrl(freshThumb)) {
        thumbnailCacheRef.current[mediaId] = freshThumb;
        await localStorageService
          .saveThumbnailReference(mediaId, freshThumb, resolveMediaInfo(msg).mediaType)
          .catch(() => {});
      }
      if (freshUrl) {
        resolvedFullUrlRef.current[mediaId] = freshUrl;
        // No prefetch: the RN-cache prefetch of the FULL media URL bypassed
        // tap-to-download (and warmed a cache nothing renders from).
      }
      if (freshUrl || freshThumb) {
        setThumbnailCacheVersion((v) => v + 1);
        // Persist the healed URL so the 403→resolve round-trip doesn't repeat
        // on the next mount. Fire-and-forget; NEVER for view-once — those rows
        // must never re-reference media.
        const isViewOnce = Boolean(msg?.isViewOnce || msg?.viewOnce || msg?.payload?.isViewOnce);
        const rowId = msg?.messageId || msg?.serverMessageId || msg?.id || null;
        if (!isViewOnce && rowId) {
          ChatDatabase.updateMessageMediaUrl(rowId, {
            mediaUrl: freshUrl,
            mediaThumbnailUrl: freshThumb && !isLikelyVideoFileUrl(freshThumb) ? freshThumb : null,
          }).catch(() => {});
        }
      }
    } catch { /* best-effort — a broken preview simply stays broken */ }
  }, []);

  // IMPROVED: Better function to check if media is downloaded
  // Broadcast-channel media is public (uploaded via the Status media pipeline)
  // and one-way — there's no per-user mediaId to sign a download with. So we
  // render it straight from the remote URL, exactly like the web client, rather
  // than gating it behind the 1-1 download flow (which would never resolve).
  const isBroadcastMedia = (msg) =>
    Boolean((chatData?.chatType === 'broadcast' || chatData?.isBroadcast) &&
      (msg?.mediaUrl || msg?.mediaThumbnailUrl || msg?.previewUrl));

  // Per MESSAGE, never per mediaId: a forward / re-send reuses the same
  // mediaId, and deleting one copy from the gallery must not blur the others.
  const goneKeysFor = (msg) => Array.from(new Set([
    normalizeId(msg?.serverMessageId),
    normalizeId(msg?.id),
    normalizeId(msg?.tempId),
    getMessageKey(msg),
  ].filter(Boolean)));
  const isMediaGone = (msg) => goneKeysFor(msg).some((k) => goneMedia[k]);

  // The ONE record behind a bubble: where this message's media file is stored on this device
  // (the message row's `local_uri` / the media record kept under the media id). The server's own
  // `isMediaDownloaded` flag is deliberately NOT consulted — it is shared by every group member
  // and every device of the account, so another device's download must not unblur this one.
  const rawLocalPath = (msg) => {
    if (!msg) return null;
    if (msg.localUri) return msg.localUri;
    const state = resolveMediaState(msg);
    if (state?.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADED && state?.localPath) return state.localPath;
    for (const key of getMediaKeyCandidates(msg)) {
      if (downloadedMedia[key]) return downloadedMedia[key];
    }
    return null;
  };

  // Stored path → where the file really is (see mediaPathCheck). Unchecked paths are trusted; a missing
  // file never reaches here (its record + row are dropped, so there is no stored path left).
  const liveLocalPath = (stored) => {
    if (!stored) return null;
    if (!isRebasableAppPath(stored)) return stored;
    const checked = mediaPathCheck[stored];
    return checked === undefined ? stored : checked;
  };

  const isMediaDownloaded = (msg) => {
    if (!msg) return false;

    // Broadcast media is always "available" — served directly from its remote URL.
    if (isBroadcastMedia(msg)) return true;

    // Deleted by the user from the device/gallery → not downloaded any more.
    if (isMediaGone(msg)) return false;

    // Downloaded ⇔ the file is stored here (and, once checked, still exists).
    return Boolean(resolveDownloadedUri(msg));
  };

  const resolveDownloadedUri = (msg) => {
    if (!msg) return null;

    // Broadcast media resolves straight to its (secure) remote URL — no local
    // download file exists, and web renders the same URL directly.
    if (isBroadcastMedia(msg)) {
      const remote = msg.mediaUrl || msg.mediaThumbnailUrl || msg.previewUrl;
      if (remote) return toSecureMediaUri(remote);
    }

    if (isMediaGone(msg)) return null;

    const live = liveLocalPath(rawLocalPath(msg));
    if (live) return live;

    // Fallback: check payload file uri (sender's own media)
    if (msg.payload?.file?.uri) {
      return msg.payload.file.uri;
    }

    return null;
  };

  const resolveMediaState = (msg) => {
    if (!msg || !mediaDownloadStates) {
      return {
        status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
        progress: 0,
        localPath: null,
      };
    }
    const keys = getMediaKeyCandidates(msg);
    for (const key of keys) {
      if (mediaDownloadStates[key]) {
        return {
          ...mediaDownloadStates[key],
          status: normalizeDownloadStatus(mediaDownloadStates[key]?.status),
        };
      }
    }
    return {
      status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
      progress: 0,
      localPath: null,
    };
  };

  const resolveMediaProgress = (msg) => {
    const keys = getMediaKeyCandidates(msg);
    for (const key of keys) {
      if (typeof downloadProgress[key] === 'number') {
        return downloadProgress[key];
      }
    }

    const state = resolveMediaState(msg);
    if (
      state?.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING ||
      state?.status === MEDIA_DOWNLOAD_STATUS.PAUSED
    ) {
      return Math.max(0, Math.min(1, Number(state?.progress || 0) / 100));
    }

    return 0;
  };

  const resolveUploadProgress = (msg) => {
    const keys = getMediaKeyCandidates(msg);
    for (const key of keys) {
      if (typeof uploadProgress[key] === 'number') {
        return Math.max(0, Math.min(1, Number(uploadProgress[key] || 0)));
      }
    }
    return 0;
  };

  // Is the FILE still being uploaded (bytes in flight), vs. merely awaiting the
  // realtime ack? After a successful upload the message carries a real (non-temp)
  // mediaId and/or a remote http mediaUrl; at that point sendMessageViaSocket
  // flips the row back to 'sending' for the honest delivery clock — which must
  // NOT re-show the upload progress ring. Only a row with no real media yet is
  // genuinely still uploading.
  const isMediaStillUploading = (msg) => {
    if (!msg) return false;
    if (msg.status !== 'sending' && msg.status !== 'uploading') return false;
    const mediaId = String(msg.mediaId || msg.payload?.mediaId || '');
    const hasRealMediaId = mediaId && !/^temp_/i.test(mediaId);
    const url = String(msg.mediaUrl || msg.previewUrl || '');
    const hasRemoteUrl = /^https?:\/\//i.test(url);
    return !(hasRealMediaId || hasRemoteUrl);
  };

  // ===== WhatsApp-style pause/resume/cancel wiring =====
  // Uploads are keyed by the optimistic bubble's tempId (== the persisted
  // media_upload_queue row + socket clientMessageId).
  const isUploadPausedFor = (msg) => Boolean(pausedUploads?.[String(msg?.tempId || msg?.id || '')]);

  // Downloads are keyed by the resolved mediaId (same key MediaDownloadManager
  // uses). Resume goes back through the normal tap-to-download flow — the
  // persisted resumeData continues from the partial bytes.
  const handlePauseDownload = (msg) => {
    const mediaId = getResolvedMediaId(msg);
    if (mediaId) mediaDownloadManager.pause(mediaId).catch(() => {});
  };
  const handleResumeDownload = (msg) => {
    handleDownloadWithPersistence(msg);
  };
  const handleCancelDownload = (msg) => {
    const mediaId = getResolvedMediaId(msg);
    if (mediaId) mediaDownloadManager.cancel(mediaId).catch(() => {});
  };

  const {
    flatListRef,
    chatData,
    // The resolved thread id. Its arrival is the signal that initializeChat has
    // finished — see the pendingShare effect, which must not send before that.
    chatId: activeChatId,
    amNotGroupMember,
    liveMemberCount,
    getUserColor,
    groupMembersMap,
    messages,
    isLoadingInitial,
    isRefreshing,
    isManualReloading,
    isSearching,
    search,
    handleSearch,
    clearSearch,
    searchResults,
    currentSearchIndex,
    goToNextResult,
    goToPreviousResult,
    selectedMessage,
    handleToggleSelectMessages,
    clearSelectedMessages,
    handleDeleteSelected,
    promptDeleteSingleMessage,
    text,
    setText,
    handleTextChange,
    handleSendText,
    scheduleMessage,
    cancelScheduledMessage,
    sendLocationMessage,
    sendContactMessage,
    pendingMedia,
    setPendingMedia,
    openMediaOptions,
    showMediaOptions,
    closeMediaOptions,
    handlePickMedia,
    sendMedia,
    sendMediaGroup,
    mediaViewer,
    closeMediaViewer,
    handleDownloadMedia,
    downloadedMedia,
    downloadProgress,
    uploadProgress,
    mediaDownloadStates,
    pausedUploads,
    pauseMediaUpload,
    resumeMediaUpload,
    cancelMediaUpload,
    markMediaRemovedLocally,
    resendMessage,
    isPeerTyping,
    renderStatusText,
    isLoadingMore,
    isBackfilling,
    hasMoreMessages,
    onRefresh,
    loadMoreMessages,
    jumpToMessage,
    currentUserId,
    isChatMuted,
    muteUntil,
    toggleChatMute,
    clearChatForMe,
    clearChatForEveryone,
    markVisibleIncomingAsRead,
    editingMessage, startEditMessage, cancelEditMessage, submitEditMessage,
    replyTarget, startReply, cancelReply,
    toggleReaction, removeReaction, fetchReactionList,
  } = useChatLogic({ navigation, route });

  // Step 19 — auto-download catch-up: media that arrived while the phone was
  // offline (or before auto-download was switched on) is asked for again when
  // its bubble comes on screen. Only VISIBLE bubbles, each once per screen
  // visit; never the whole history. Settings + the never-automatic gate
  // (gallery-deleted, paused, cancelled, view once…) decide inside the runner.
  const autoAskedRef = useRef(new Set());
  const autoCatchUpVisibleRef = useRef(null);
  const lastVisibleItemsRef = useRef([]);
  autoCatchUpVisibleRef.current = (items) => {
    lastVisibleItemsRef.current = items || [];
    (items || []).forEach((m) => {
      if (!m || !isAutoDownloadCandidate(m)) return;
      const key = getMessageKey(m);
      if (!key || autoAskedRef.current.has(key)) return;
      autoAskedRef.current.add(key);
      if (isMediaGone(m)) return;
      autoDownloadMessage(m, { myUserId: currentUserId, chatId: activeChatId || m?.chatId || null });
    });
  };
  // Back online while this chat is open: ask the bubbles on screen once more
  // (they were asked while offline, when nothing could start).
  useEffect(() => {
    let wasOnline = true;
    const off = NetInfo.addEventListener((st) => {
      const online = Boolean(st?.isConnected);
      if (online && !wasOnline) {
        autoAskedRef.current.clear();
        try { autoCatchUpVisibleRef.current?.(lastVisibleItemsRef.current); } catch { /* silent */ }
      }
      wasOnline = online;
    });
    return () => { try { off(); } catch { /* ignore */ } };
  }, []);
  // Step 20 — this chat's own auto-download rule changed (Contact/Group info):
  // ask the bubbles on screen again so "On" takes effect right away.
  useEffect(() => subscribeChatAutoDownloadRules((changedId) => {
    if (!changedId || String(changedId) !== String(activeChatId || '')) return;
    autoAskedRef.current.clear();
    try { autoCatchUpVisibleRef.current?.(lastVisibleItemsRef.current); } catch { /* silent */ }
  }), [activeChatId]);
  // Latest handleDownloadMedia for memoized callbacks (voice-note playback).
  const handleDownloadMediaRef = useRef(handleDownloadMedia);
  handleDownloadMediaRef.current = handleDownloadMedia;

  // A downloaded file in the shared WhatsApp-style folder that no longer exists
  // was deleted from the gallery → mark it gone (blurred bubble). Checked when
  // the messages change and whenever the app returns to the foreground (the
  // user deletes it in the gallery app, then comes back).
  const scanGoneMediaRef = useRef(null);
  scanGoneMediaRef.current = () => {
    const gone = [];
    (messages || []).forEach((m) => {
      const t = String(m?.type || m?.messageType || '').toLowerCase();
      if (!['image', 'video', 'audio', 'voice', 'file', 'document'].includes(t)) return;
      if (isMediaGone(m)) {
        // Already gone: make sure a server link exists for the blurred preview.
        healExpiredMediaUrl(m).catch?.(() => {});
        return;
      }
      const uri = resolveDownloadedUri(m);
      if (uri && isInWhatsappMediaFolder(uri) && !whatsappMediaFileExists(uri)) {
        gone.push(...goneKeysFor(m));
      }
    });
    if (gone.length) markMediaGone(gone);

    // Saved-to-Photos/gallery copies the user has since deleted there.
    const tracked = galleryAssetsRef.current || {};
    const assetKeyOf = (m) => normalizeId(m?.serverMessageId) || normalizeId(m?.id) || getMessageKey(m);
    const candidates = (messages || []).filter((m) => {
      const key = assetKeyOf(m);
      return key && tracked[key] && !isMediaGone(m);
    });
    if (!candidates.length) return;
    (async () => {
      try {
        const perm = await MediaLibrary.getPermissionsAsync();
        if (!perm?.granted) return; // can't tell deleted from not-visible
        const deleted = [];
        for (const m of candidates) {
          const assetId = tracked[assetKeyOf(m)];
          let info = null;
          let lookupFailed = false;
          try { info = await MediaLibrary.getAssetInfoAsync(assetId); }
          catch (e) { lookupFailed = !/not.?found|doesn.?t exist|no asset/i.test(String(e?.message || '')); }
          if (!info && !lookupFailed) {
            deleted.push(...goneKeysFor(m));
            healExpiredMediaUrl(m).catch?.(() => {});
          }
        }
        if (deleted.length) markMediaGone(deleted);
      } catch { /* best-effort */ }
    })();
  };
  useEffect(() => { scanGoneMediaRef.current?.(); }, [messages]);

  // A media marked gone that has since been downloaded again (tap, viewer, or
  // the automatic retry on reconnect) → un-blur it, once its file is verified.
  useEffect(() => {
    const goneKeys = Object.keys(goneMedia || {});
    if (!goneKeys.length) return;
    const candidates = [];
    (messages || []).forEach((m) => {
      const keys = goneKeysFor(m);
      const markedAt = Math.max(0, ...keys.map((k) => Number(goneMedia[k] || 0)));
      if (!markedAt) return;
      const st = resolveMediaState(m);
      if (st?.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADED && st?.localPath
        && Number(st?.updatedAt || 0) > markedAt) {
        candidates.push({ keys, path: st.localPath });
      }
    });
    if (!candidates.length) return;
    let cancelled = false;
    (async () => {
      const back = [];
      for (const c of candidates) {
        if (await verifyFileExists(c.path)) back.push(...c.keys);
      }
      if (!cancelled && back.length) unmarkMediaGone(back);
    })().catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaDownloadStates, goneMedia, messages]);

  // Check the stored files behind the visible media bubbles (see mediaPathCheck): a stale path
  // from an old iOS app container is re-based and healed in place; a file that is really gone
  // drops its record so the bubble offers the download again (and the download works).
  const verifyMediaPathsRef = useRef(null);
  verifyMediaPathsRef.current = () => {
    const todo = new Map(); // stored path → messages that use it
    for (const msg of messages || []) {
      if (!msg || !isMediaType(msg) || isBroadcastMedia(msg)) continue;
      if (msg?.isViewOnce || msg?.viewOnce || msg?.payload?.isViewOnce) continue;
      const stored = rawLocalPath(msg);
      if (!stored || !isRebasableAppPath(stored) || mediaPathAskedRef.current.has(stored)) continue;
      if (!todo.has(stored)) todo.set(stored, []);
      todo.get(stored).push(msg);
    }
    if (!todo.size) return;
    todo.forEach((_, stored) => mediaPathAskedRef.current.add(stored));
    (async () => {
      const results = await Promise.all([...todo.keys()].map(async (stored) => [stored, await localStorageService.resolveExistingPath(stored)]));
      // Only "the file is here (maybe re-based)" is remembered. A missing file is healed below
      // (record + row dropped), and its path is asked about again if a later download recreates
      // it — a remembered "missing" verdict would blur a freshly re-downloaded file.
      setMediaPathCheck((prev) => {
        const next = { ...prev };
        results.forEach(([stored, live]) => { if (live) next[stored] = live; else delete next[stored]; });
        return next;
      });
      for (const [stored, live] of results) {
        for (const msg of todo.get(stored) || []) {
          const rowId = msg?.serverMessageId || msg?.id || msg?.tempId || null;
          const mediaId = getResolvedMediaId(msg);
          if (live && live !== stored) {
            // Same file, new container path: heal the row and the media record.
            if (rowId) ChatDatabase.setMessageLocalUri(rowId, live).catch(() => {});
            if (mediaId) localStorageService.repointMediaRecord(mediaId, live).catch(() => {});
          } else if (!live) {
            if (rowId) ChatDatabase.setMessageLocalUri(rowId, null).catch(() => {});
            if (mediaId) localStorageService.forgetMediaRecord(mediaId).catch(() => {});
            markMediaRemovedLocally(goneKeysFor(msg)).catch(() => {});
            // Not found even after re-basing = the file was deleted from the device (the
            // Android shared folder matches the same TalksTry/Media marker, so a gallery delete
            // lands here). Blur the bubble; downloading it shows "Couldn't download".
            markMediaGone(goneKeysFor(msg));
          }
        }
        if (!live) mediaPathAskedRef.current.delete(stored);
      }
    })().catch(() => {});
  };
  useEffect(() => { verifyMediaPathsRef.current?.(); }, [messages, mediaDownloadStates, downloadedMedia]);
  useEffect(() => {
    const sub = RNAppState.addEventListener('change', (st) => {
      if (st === 'active') scanGoneMediaRef.current?.();
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    translationMountedRef.current = true;
    return () => {
      translationMountedRef.current = false;
      clearTimeout(translationRetryTimerRef.current);
    };
  }, []);

  // Track the reader's language for the async guard below. Nothing is cleared:
  // both the seen-set tokens and the translation map are already scoped by
  // language, so previous languages stay valid and switching back is instant.
  useEffect(() => {
    translationLanguageRef.current = language;
  }, [language]);

  /**
   * The single gate every translation path goes through.
   *
   * Translation is RECIPIENT-SIDE and OPT-IN:
   *
   *  • `hasLanguagePreference` — a user who never picked a language sees every
   *    message exactly as it was sent. Note this is not the same as picking
   *    English: an explicit English pick does translate incoming Hindi.
   *
   *  • `!isOwnMessage` — you wrote it, so you already read it. Translating your
   *    own outgoing text would rewrite your words back at you in a language you
   *    did not type them in.
   *
   *  • `!isTranslationOff` — the picker's "Don't translate" row. A reader can
   *    have an explicit preference and still want every message exactly as it
   *    was sent, in whatever language it arrived.
   *
   * Neither of these touches what is stored or sent. `msg.text` is never
   * overwritten and no translation reaches the server, so the same message can
   * be rendered differently on every recipient's device.
   */
  const isOwnMessage = useCallback((msg) => (
    isOutgoingMessage(msg, currentUserId)
  ), [currentUserId]);

  const shouldTranslateMessage = useCallback((msg) => (
    hasLanguagePreference
    && !isTranslationOff(language)
    && !isOwnMessage(msg)
    && isTranslatableMessage(msg)
  ), [hasLanguagePreference, language, isOwnMessage]);

  /**
   * Translation for one message, resolved DURING RENDER.
   *
   * State is checked first, then the on-disk cache synchronously. That second
   * step is what removes the flicker: a message whose translation is already
   * cached is painted translated in its FIRST frame, instead of showing the
   * original and being swapped a tick later by the effect below.
   *
   * Returns undefined when there is nothing cached — the caller then decides
   * whether to show the translating loader (see translatingKeys) or the
   * original.
   */
  const translationFor = useCallback((msg, messageKey) => {
    if (!languageReady) return undefined;
    const slot = `${messageKey}::${language}`;
    const known = messageTranslations[slot];
    if (known != null) return known;
    if (!shouldTranslateMessage(msg)) return undefined;
    const body = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!body) return undefined;
    return peekTranslation(body, language, 'auto') ?? undefined;
  }, [languageReady, language, messageTranslations, shouldTranslateMessage]);

  // Repaint from the PERSISTED cache before asking the network anything.
  //
  // messageTranslations is component state, so reopening a chat starts empty —
  // which is why a message translated in the previous session came back in
  // English. The on-disk translation cache already holds the string, so one
  // synchronous sweep restores every previously translated bubble in the first
  // frame: no requests, and it works with no connectivity at all.
  useEffect(() => {
    if (!languageReady) return undefined;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    let alive = true;
    ensureTranslationCacheReady().then(() => {
      if (!alive) return;
      const seeded = {};
      messages.forEach((msg, index) => {
        if (!shouldTranslateMessage(msg)) return;
        const body = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!body) return;
        const slot = `${getMessageKey(msg, index)}::${language}`;
        if (messageTranslations[slot] != null) return;
        const hit = peekTranslation(body, language, 'auto');
        if (hit) seeded[slot] = hit;
      });
      if (Object.keys(seeded).length === 0) return;
      setMessageTranslations((prev) => ({ ...seeded, ...prev }));
    });
    return () => { alive = false; };
  }, [messages, language, languageReady, messageTranslations, shouldTranslateMessage]);

  // Translate the loaded text messages once each. The service caches by text +
  // language and caps itself at 4 concurrent requests, so this stays cheap.
  // Messages carrying @mentions are skipped — translating them mangles names.
  useEffect(() => {
    // Never run under a provisional language: before the saved preference is
    // read back `language` is still 'en', and a pass at that point answers
    // "nothing to do" for every English message and caches that verdict.
    if (!languageReady) return undefined;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    const pending = [];
    messages.forEach((msg, index) => {
      if (!shouldTranslateMessage(msg)) return;
      const body = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!body) return;
      const key = getMessageKey(msg, index);
      const slot = `${key}::${language}`;
      // Work is derived from STATE, not from a fire-and-forget token set: a
      // slot is pending unless it already has a translation, was answered as
      // "nothing to do", is being fetched right now, or has failed too often.
      if (messageTranslations[slot] != null) return;
      if (translationSkipRef.current.has(slot)) return;
      if (translationInflightRef.current.has(slot)) return;
      if ((translationFailRef.current.get(slot) || 0) >= TRANSLATION_MAX_ATTEMPTS) return;
      translationInflightRef.current.add(slot);
      pending.push({ key, slot, body });
    });
    if (pending.length === 0) return undefined;

    if (__DEV__) {
      console.log(`[chat-translate] language=${language} pending=${pending.length}`);
    }

    // NOTE: no per-run cancellation flag here, deliberately.
    //
    // This effect depends on `messages`, and an INCOMING message triggers a
    // burst of further `messages` updates (delivery receipt → read receipt →
    // status sent/delivered/seen → SQLite refresh). A cleanup that flipped an
    // `alive` flag would abort the translation that was still in flight for the
    // message that had just arrived — and because its slot is already marked
    // in-flight/seen it would never be retried, so the bubble stayed
    // untranslated until the screen was reopened with a fresh Set.
    //
    // A result is therefore only discarded when the screen unmounted or the
    // reader changed language, both of which outlive a single effect run.
    let deferred = false;
    // A slot answered "nothing to translate" is recorded in a REF, so it
    // re-renders nothing — and its bubble would keep showing the translating
    // placeholder until the deadline expired. Remember that it happened and
    // nudge the memo once the flush is done.
    let skipped = false;
    // Results are collected and committed in ONE setState per flush rather than
    // one per message. Committing individually re-rendered the whole FlatList
    // once per translated bubble — opening a chat with 50 of them meant 50 full
    // list passes and visible jank.
    let batch = null;
    let flushTimer = null;
    const commit = () => {
      flushTimer = null;
      const ready = batch;
      batch = null;
      if (!ready || !translationMountedRef.current) return;
      if (translationLanguageRef.current !== language) return;
      setMessageTranslations((prev) => {
        let changed = false;
        const next = { ...prev };
        Object.entries(ready).forEach(([slot, value]) => {
          if (next[slot] !== value) { next[slot] = value; changed = true; }
        });
        return changed ? next : prev;
      });
    };
    const queueTranslation = (slot, value) => {
      if (!batch) batch = {};
      batch[slot] = value;
      // A microtask-ish window: everything that resolves in the same tick — the
      // common case, since cache hits settle together — lands in one render.
      if (flushTimer == null) flushTimer = setTimeout(commit, 0);
    };

    Promise.all(pending.map(async ({ slot, body }) => {
      let outcome = { text: body, status: 'failed' };
      try {
        outcome = await translateDetailed(body, language, 'auto');
      } catch (error) {
        if (__DEV__) console.warn('[chat-translate] unexpected error', error?.message || error);
      }
      translationInflightRef.current.delete(slot);
      if (!translationMountedRef.current) return;
      if (translationLanguageRef.current !== language) return;

      // The on-device model is still downloading, so nothing was attempted —
      // this must NOT eat a retry. The timer at the end of this effect brings
      // it back once the model is in place.
      if (outcome.status === 'deferred') { deferred = true; return; }

      if (outcome.status === 'failed') {
        // Keep it retryable — the retry timer below (and any messages/language
        // update) tries again, up to TRANSLATION_MAX_ATTEMPTS so a dead network
        // can't spin forever.
        const attempts = (translationFailRef.current.get(slot) || 0) + 1;
        translationFailRef.current.set(slot, attempts);
        if (__DEV__) console.warn(`[chat-translate] failed (${attempts}) "${body.slice(0, 30)}"`);
        return;
      }
      translationFailRef.current.delete(slot);

      if (outcome.status === 'translated' && outcome.text && outcome.text !== body) {
        queueTranslation(slot, outcome.text);
        return;
      }
      // 'skipped' / 'unchanged' — a definitive "nothing to show", so stop asking.
      translationSkipRef.current.add(slot);
      skipped = true;
    })).then(() => {
      // Land whatever is still batched, even if the flush timer has not run.
      if (flushTimer != null) { clearTimeout(flushTimer); commit(); }

      // Drop the placeholder off every bubble that turned out to need no
      // translation at all.
      if (skipped && translationMountedRef.current) setTranslationHoldTick((n) => n + 1);

      // Self-heal. Anything still owed a translation — deferred because its
      // on-device model is still downloading, or failed with retries left — gets
      // one scheduled wake-up. Without this the chat sat in English until the
      // user reopened it, even once the model had landed.
      if (!translationMountedRef.current) return;
      if (translationLanguageRef.current !== language) return;
      const suffix = `::${language}`;
      const retryable = deferred || Array.from(translationFailRef.current.entries())
        .some(([key, n]) => n < TRANSLATION_MAX_ATTEMPTS && key.endsWith(suffix));
      if (!retryable) return;
      clearTimeout(translationRetryTimerRef.current);
      translationRetryTimerRef.current = setTimeout(() => {
        if (translationMountedRef.current) setTranslationRetryTick((n) => n + 1);
      }, Math.max(getRetryDelay(), TRANSLATION_RETRY_MIN_MS));
    }).catch(() => {});

    return undefined;
  }, [messages, language, languageReady, messageTranslations, translationRetryTick, shouldTranslateMessage]);

  // When the user shares media into the app from the native share sheet,
  // ShareInboxScreen opens this thread with a `pendingShare` param. Feed those
  // files through the SAME sendMedia pipeline an in-app attachment uses (optimistic
  // bubble → compression → chunked upload → OutboxWorker retry). Runs once, then
  // clears the param so a re-focus can't resend.
  const consumedShareRef = useRef(false);
  useEffect(() => {
    const share = route?.params?.pendingShare;
    if (!share || consumedShareRef.current) return;
    // A business chat is read-only — never send a share into it.
    if (isBusinessChat(chatData)) {
      consumedShareRef.current = true;
      navigation.setParams({ pendingShare: undefined });
      return;
    }
    // WAIT for the thread to finish initializing before sending.
    //
    // sendMedia stamps its optimistic row with chatIdRef/currentUserIdRef, and
    // useChatLogic's initializeChat only assigns those AFTER an await (the cached
    // user-info read). This effect runs in the SAME effect flush, i.e. while that
    // await is still pending — so firing immediately produced a bubble with
    // chatId AND senderId null. Such a row fails the `messages` chat filter and is
    // then wiped by initializeChat's cache-miss reset, so it never paints; the
    // thread only showed the media once the SERVER copy came back. That looked
    // "instant" for an image (sub-second upload) but left a shared video or
    // document with no bubble at all for the whole upload.
    //
    // `chatId` is set inside initializeChat right before the messages load, so its
    // arrival is the precise "safe to send" signal; currentUserId is set in the
    // same block. The effect re-runs when they land and sends then.
    if (!activeChatId || !currentUserId) return;
    consumedShareRef.current = true;

    (async () => {
      try {
        for (const item of share.files || []) {
          if (!item?.file?.uri) continue;
          // An EMPTY file must never be sent. A share can hand us a 0-byte file
          // (a snapshot that failed to write, a provider that gave us nothing),
          // and uploading it produced a message with a blank picture on BOTH
          // sides — the receiver had no way to tell it wasn't a real photo.
          // eslint-disable-next-line no-await-in-loop
          let emptyFile = false;
          try {
            // eslint-disable-next-line no-await-in-loop
            const info = await FileSystem.getInfoAsync(item.file.uri, { size: true });
            emptyFile = info?.exists && (info.size ?? 0) === 0;
          } catch (_) { /* unreadable → let the upload decide */ }
          if (emptyFile) {
            console.warn('[SHARE] skipped empty file', item.file?.name || item.file?.uri);
            try {
              const { ToastAndroid: T, Platform: P, Alert: A } = require('react-native');
              const msg = "Couldn't share that file — it was empty";
              if (P.OS === 'android') T.show(msg, T.SHORT); else A.alert('', msg);
            } catch (_) { /* */ }
            continue;
          }
          // Multi-chat Share: the other chosen chats get the SAME uploaded file
          // once this upload finishes (services/shareFanout). Registered under
          // the bubble's tempId BEFORE the upload so a fast upload can't beat it.
          const fanout = Array.isArray(share.fanout) ? share.fanout : [];
          const tempId = `temp_media_${Date.now()}_${Math.random()}`;
          if (fanout.length) {
            // eslint-disable-next-line no-await-in-loop
            await registerShareFanout(tempId, fanout).catch(() => {});
          }
          // eslint-disable-next-line no-await-in-loop
          await sendMedia({ file: item.file, type: item.type }, { tempId }).catch(() => {});
        }

        // A text/URL share (sharing a link from a browser) carries no files —
        // normalizeShare only sets `text` when `files` is empty. Prefill the
        // composer instead of auto-sending, so the user can add a note first.
        // Without this the share was silently dropped: the loop above found
        // nothing and the param was cleared, leaving the user in the chat with
        // no idea the link never arrived.
        if (share.text) {
          setText(share.text);
        }
      } finally {
        // Drop the param so navigating back into this screen never replays it.
        navigation.setParams({ pendingShare: undefined });
      }
    })();
  }, [route?.params?.pendingShare, activeChatId, currentUserId, sendMedia, setText, navigation]);

  // ── Draft (WhatsApp-style) ────────────────────────────────────────────────
  // Unsent text is kept per chat (chatDraftStore) so leaving the chat doesn't
  // lose it: the list shows a green "Draft:" row and reopening puts it back in
  // the box. Sending empties the box, which clears the draft. Saving only
  // starts once this chat's draft has been restored, so the box's initial ''
  // can't wipe it first. While editing a message the box holds THAT message's
  // text — never saved — and the draft comes back when the edit ends.
  // grp_<now> is initializeChat's last-resort id, not a real chat.
  const draftChatId = activeChatId && !/^grp_\d+$/.test(String(activeChatId)) ? String(activeChatId) : '';
  const draftRestoredForRef = useRef('');
  const draftTextRef = useRef(text);
  draftTextRef.current = text;
  const draftEditingRef = useRef(Boolean(editingMessage));
  draftEditingRef.current = Boolean(editingMessage);
  const draftWasEditingRef = useRef(false);

  useEffect(() => {
    if (!draftChatId || draftRestoredForRef.current === draftChatId) return undefined;
    let cancelled = false;
    loadChatDrafts().then(() => {
      if (cancelled) return;
      draftRestoredForRef.current = draftChatId;
      const saved = getChatDraft(draftChatId);
      // Something already in the box (a shared link, fast typing) wins.
      if (saved && !draftTextRef.current && !draftEditingRef.current) setText(saved);
    });
    return () => { cancelled = true; };
  }, [draftChatId, setText]);

  useEffect(() => {
    if (!draftChatId || draftRestoredForRef.current !== draftChatId) return undefined;
    if (editingMessage) {
      draftWasEditingRef.current = true;
      return undefined;
    }
    if (draftWasEditingRef.current) {
      draftWasEditingRef.current = false;
      const saved = getChatDraft(draftChatId);
      if (saved && !text) setText(saved);
      return undefined;
    }
    const t = setTimeout(() => setChatDraft(draftChatId, text), 300);
    return () => clearTimeout(t);
  }, [text, draftChatId, editingMessage, setText]);

  // Leaving the chat: write whatever is in the box right now (the debounce
  // above may not have fired yet).
  useEffect(() => () => {
    if (!draftChatId || draftRestoredForRef.current !== draftChatId || draftEditingRef.current) return;
    setChatDraft(draftChatId, draftTextRef.current);
  }, [draftChatId]);

  // ── First-paint loading UX (local-first + spinner) ────────────────────────
  // Messages render from SQLite instantly. A small spinner appears ONLY if
  // that local read is slow (>200ms) and, once shown, stays ≥300ms so it never
  // flickers (useDelayedVisible). A long stall with nothing loaded surfaces a
  // retry. Sub-threshold loads fall straight through to the list — no flash.
  const initialLoading = isLoadingInitial && messages.length === 0;
  const showSkeleton = useDelayedVisible(initialLoading, { delay: 200, minVisible: 300 });
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  useEffect(() => {
    if (!initialLoading) { setLoadTimedOut(false); return undefined; }
    const t = setTimeout(() => setLoadTimedOut(true), 12000);
    return () => clearTimeout(t);
  }, [initialLoading]);

  // A blocked user (set by an admin) can still browse chats but cannot send.
  // The server rejects sends too; this just gives immediate feedback.
  const amBlocked = useSelector((s) => s?.profile?.isBlocked);

  // My avatar — shown on the sender side of a voice-note bubble (WhatsApp shows
  // the SENDER's avatar with a mic badge next to the waveform).
  const myProfileImage = useSelector((s) =>
    s?.profile?.profileData?.profileImage
    || s?.profile?.profileData?.profileImageThumbnailUrl
    || null,
  );

  // Business-API sender: a read-only inbox (no calls, composer, reply, react,
  // forward, select or edit) — see utils/businessChat.
  const isBusiness = isBusinessChat(chatData);

  // User-to-user (contact) block state for this 1-1 chat. `iBlockedPeer` hides
  // the composer with an Unblock CTA; `peerBlockedMe` silently disables sending.
  const chatPeerId = chatData?.peerUser?._id || chatData?.peerUserId || null;
  const iBlockedPeer = useSelector((s) =>
    chatPeerId ? (s?.block?.blockedIds || []).map(String).includes(String(chatPeerId)) : false,
  );
  const peerBlockedMe = useSelector((s) =>
    chatPeerId ? (s?.block?.blockedByIds || []).map(String).includes(String(chatPeerId)) : false,
  );
  const blockDispatch = useDispatch();

  // Live verified-badge override for the header. chatData is built from static
  // route params, so when an admin toggles the badge while this thread is open
  // the realtime `profile:update` path (RealtimeChatContext) re-emits it here.
  const [liveVerified, setLiveVerified] = useState(null);
  useEffect(() => {
    if (!chatPeerId) return undefined;
    const sub = DeviceEventEmitter.addListener('peer:profile:updated', (p) => {
      if (p && String(p.userId) === String(chatPeerId) && typeof p.isVerified === 'boolean') {
        setLiveVerified(p.isVerified);
      }
    });
    return () => sub.remove();
  }, [chatPeerId]);

  // Live broadcast-channel branding override. Like liveVerified above, chatData
  // is a static snapshot — when the admin renames / re-logos the channel while
  // this thread is open, RealtimeChatContext re-emits the update here.
  const [liveChannel, setLiveChannel] = useState(null);
  useEffect(() => {
    const isBroadcast = Boolean(chatData?.chatType === 'broadcast' || chatData?.isBroadcast);
    if (!isBroadcast) return undefined;
    const myChannelId = String(
      chatData?.broadcastChannelId || chatData?.chatId || chatData?._id || route?.params?.chatId || '',
    );
    if (!myChannelId) return undefined;
    const sub = DeviceEventEmitter.addListener('broadcast:channel:updated', (p) => {
      if (!p || String(p.channelId) !== myChannelId) return;
      setLiveChannel((prev) => ({
        ...(prev || {}),
        ...(p.chatName != null ? { chatName: p.chatName } : {}),
        ...(p.chatAvatar !== undefined ? { chatAvatar: p.chatAvatar } : {}),
        ...(typeof p.isVerified === 'boolean' ? { isVerified: p.isVerified } : {}),
      }));
    });
    return () => sub.remove();
  }, [chatData?.chatType, chatData?.isBroadcast, chatData?.broadcastChannelId, chatData?.chatId, chatData?._id, route?.params?.chatId]);

  // Sync chatData to ref for callbacks declared before destructuring (web TDZ fix)
  useEffect(() => { chatDataRef.current = chatData; }, [chatData]);

  // Screenshot detection — notifies the peer that this user captured the chat.
  // Silent for the screenshotter (the system message is hidden on their side
  // server-side via deletedFor + skipped chat-summary update).
  //
  // Why permissions: on Android, expo-screen-capture's listener is backed by a
  // ContentObserver on MediaStore. Without READ_MEDIA_IMAGES / READ_EXTERNAL_STORAGE
  // the observer never receives change notifications, so the listener silently
  // never fires — that's the "some devices don't notify" bug. We request the
  // permission lazily right before subscribing.
  useEffect(() => {
    const isGroup = Boolean(chatData?.chatType === 'group' || chatData?.isGroup);
    if (isGroup) return undefined;

    const peerId = chatData?.peerUser?._id || chatData?.peerUserId;
    const cid = chatData?.chatId || chatData?._id || route?.params?.chatId;
    if (!peerId || !cid) return undefined;

    let sub = null;
    let cancelled = false;

    const onScreenshot = () => {
      try {
        const socket = getSocket();
        if (socket && isSocketConnected()) {
          socket.emit('chat:screenshot', {
            chatId: String(cid),
            receiverId: String(peerId),
          });
        }
      } catch (_err) {
        // best-effort — never crash the chat screen on screenshot detection
      }
    };

    (async () => {
      try {
        // The MediaStore ContentObserver behind this listener wants photo access on
        // Android 13-, but merely OPENING a chat is not a user action that justifies
        // a permission dialog — so nothing is requested here. Photos is asked for in
        // context by the actions that actually need it (pick / save / capture), and
        // once granted, screenshot detection starts working on the next chat open.
        // Subscribing without it is harmless: iOS and Android 14+ use the
        // ScreenCaptureCallback path, which needs no permission at all.
        if (cancelled) return;
        sub = ScreenCapture.addScreenshotListener(onScreenshot);
      } catch (_err) {
        // listener registration failed — nothing we can do, fail silently
      }
    })();

    return () => {
      cancelled = true;
      try { sub?.remove?.(); } catch (_err) {}
    };
  }, [chatData, route?.params?.chatId]);

  // ── Mentions ──
  const isGroupChat = Boolean(chatData?.chatType === 'group' || chatData?.isGroup);

  // Used to resolve status-reply preview owner names against the local
  // saved-contacts directory (saved name → phone number → server name).
  const { resolveName: resolveContactName } = useContactDirectory();
  // Companion resolver for the group "~push name" secondary line.
  const { pushNameOf: resolveContactPushName } = useDisplayName();
  const {
    showSuggestions: showMentionSuggestions,
    suggestions: mentionSuggestions,
    handleTextChangeForMentions,
    handleSelectionChange: handleMentionSelectionChange,
    handleSelectMention,
    getMentionsPayload,
    resetMentions,
    membersList: mentionMembersList,
  } = useMentions(isGroupChat ? groupMembersMap : null, currentUserId);

  // Tapping an in-thread call bubble in a GROUP re-dials the whole group.
  // Both live up here because `groupCallPeers` is computed far below (after the
  // early returns, so it cannot be a hook) while renderMessage — which needs it
  // — is defined above that. The ref carries the roster across without joining
  // renderMessage's dependency array, which a freshly-built array would
  // invalidate on every single render of the message list.
  const { startGroupAudioCall, startGroupVideoCall } = useCall();
  const groupCallPeersRef = useRef([]);

  const handleTextChangeWithMentions = useCallback((newText) => {
    handleTextChange(newText);
    if (isGroupChat) {
      handleTextChangeForMentions(newText);
    }
  }, [handleTextChange, isGroupChat, handleTextChangeForMentions]);

  const handleMentionSelect = useCallback((member) => {
    handleSelectMention(member, text, (newText) => {
      handleTextChange(newText);
      handleTextChangeForMentions(newText);
    });
  }, [handleSelectMention, text, handleTextChange, handleTextChangeForMentions]);

  // Reaction state.
  // `reactionMsgId` marks the message whose long-press menu is open. It stays
  // in lockstep with `menuFor` below so every existing dismissal path (back
  // press, scroll, tap-elsewhere, selection-toolbar actions) keeps working.
  const [reactionMsgId, setReactionMsgId] = useState(null);
  const [reactionDetailModal, setReactionDetailModal] = useState({ visible: false, reactions: null, selectedEmoji: null, messageId: null });
  const reactionScaleAnims = useRef({}).current;

  // ─── LONG-PRESS ACTION POPOVER ───
  // { msg, key, isMyMessage, rect } — the whole message object, not just its
  // id, so the actions run without a second lookup and the row list can be
  // filtered per message type.
  const [menuFor, setMenuFor] = useState(null);
  // The full emoji sheet is hoisted OUT of the popover: opening it from inside
  // MenuPopover's Modal would nest a Modal in a Modal.
  const [fullEmojiFor, setFullEmojiFor] = useState(null);
  // messageKey -> row view, so a long press anywhere in a row (bubble, media,
  // album cell) can measure the SAME rect.
  const messageRowRefs = useRef({});

  const closeMessageMenu = useCallback(() => {
    setMenuFor(null);
    setReactionMsgId(null);
  }, []);

  // Hardware/gesture back while the selection toolbar (or floating reaction
  // row) is up dismisses ONLY the selection — never the screen itself
  // (WhatsApp parity). Falls through to normal navigation otherwise.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (menuFor) {
        closeMessageMenu();
        return true;
      }
      if ((selectedMessage?.length || 0) > 0 || reactionMsgId) {
        clearSelectedMessages?.();
        setReactionMsgId(null);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [selectedMessage, reactionMsgId, menuFor, closeMessageMenu, clearSelectedMessages]);

  // Resolve userId to display name — saved contact name (matched by id / phone
  // hash) first, then member/peer name, then phone number.
  const getReactionUserName = useCallback((userId) => {
    if (userId === currentUserId) return 'You';
    const member = groupMembersMap?.[userId];
    const peer = !chatData?.isGroup ? chatData?.peerUser : null;
    const fallback = member?.fullName || peer?.fullName || peer?.name || userId;
    const phone = member?.mobileNumber
      || peer?.mobileNumber || peer?.mobile?.number || peer?.phone || null;
    return resolveContactName(userId, fallback, phone, {
      username: member?.userName || peer?.userName || null,
      hideContact: Boolean(member?.hideContact ?? peer?.hideContact ?? peer?.privacySettings?.hideContact),
    });
  }, [currentUserId, groupMembersMap, chatData, resolveContactName]);

  // ── View Once viewer ──────────────────────────────────────────────────
  // { streamUrl, mediaType, messageId } while open. The media streams straight
  // from the single-use URL — never downloaded to FileSystem, never cached.
  const [viewOnceViewer, setViewOnceViewer] = useState(null);
  const [viewOnceOpening, setViewOnceOpening] = useState(null); // messageId in flight
  // messageId → 'opened' | 'expired'. Instant in-memory flip the moment the
  // open succeeds (or the server says consumed/expired) — the SQLite write +
  // thread refresh make it durable, but the bubble must lock IMMEDIATELY so a
  // second tap is impossible even before the refresh lands.
  const [viewOnceLocalStatus, setViewOnceLocalStatus] = useState({});

  // Hard screenshot/recording block while the view-once media is on screen
  // (Android FLAG_SECURE via expo-screen-capture; iOS gets detection-only —
  // the chat's existing screenshot listener still fires).
  useEffect(() => {
    if (!viewOnceViewer) return undefined;
    ScreenCapture.preventScreenCaptureAsync('view-once').catch(() => {});
    return () => { ScreenCapture.allowScreenCaptureAsync('view-once').catch(() => {}); };
  }, [viewOnceViewer]);

  const openViewOnceMessage = useCallback(async (msg) => {
    const messageId = msg?.serverMessageId || msg?.id;
    // Some rows (older normalizers) miss chatId — fall back to the open chat
    // so the thread-refresh emit below always lands and the bubble flips.
    const emitChatId = msg?.chatId || chatData?.chatId || chatData?._id || null;
    if (!messageId || viewOnceOpening) return;
    if (!isConnected) {
      Alert.alert('You’re offline', 'Connect to the internet to view this media.');
      return;
    }
    setViewOnceOpening(messageId);
    try {
      const res = await apiCall('POST', `user/chat/message/${encodeURIComponent(messageId)}/view-once/open`);
      const path = res?.data?.streamUrl || res?.data?.data?.streamUrl;
      if (!path) throw new Error(res?.message || 'Could not open media');
      // streamUrl is a server-relative path (/api/v2/…) — resolve it against
      // the backend origin (BACKEND_URL already contains the /api/v2 prefix).
      const origin = String(BACKEND_URL || '').replace(/\/api\/.*$/, '').replace(/\/+$/, '');
      const streamUrl = /^https?:/i.test(path) ? path : `${origin}${path}`;
      const mediaType = msg?.viewOnce?.mediaType
        || msg?.payload?.viewOnce?.mediaType
        || (msg?.type === 'video' || msg?.mediaType === 'video' ? 'video' : 'image');
      // The bubble locks only once the media has actually LOADED
      // (markViewOnceLoaded). If it fails to load, the server lets `open` be
      // called again for 4 minutes — locking here made that impossible.
      setViewOnceViewer({ streamUrl, mediaType, messageId, chatId: emitChatId });
    } catch (err) {
      const status = err?.response?.status || err?.statusCode;
      if (status === 410) {
        setViewOnceLocalStatus((prev) => ({ ...prev, [String(messageId)]: 'expired' }));
        ChatDatabase.updateMessageViewOnce(messageId, { mediaDeleted: true, myStatus: 'expired' })
          .catch(() => {})
          .finally(() => DeviceEventEmitter.emit('chat:thread:update', { chatId: emitChatId }));
        Alert.alert('Unavailable', 'This media is no longer available.');
      } else if (status === 409) {
        setViewOnceLocalStatus((prev) => ({ ...prev, [String(messageId)]: 'opened' }));
        ChatDatabase.updateMessageViewOnce(messageId, { myStatus: 'opened' })
          .catch(() => {})
          .finally(() => DeviceEventEmitter.emit('chat:thread:update', { chatId: emitChatId }));
      } else {
        // Only 409/410 consume the message. No network, 429, 5xx: it stays
        // openable.
        Alert.alert('Couldn’t open', 'Could not open this media. Check your connection and try again.');
      }
    } finally {
      setViewOnceOpening(null);
    }
  }, [isConnected, viewOnceOpening, chatData]);

  // The view-once media rendered → now it counts as opened: lock + persist.
  const markViewOnceLoaded = useCallback((viewer) => {
    const messageId = viewer?.messageId;
    if (!messageId) return;
    setViewOnceLocalStatus((prev) => (prev[String(messageId)] === 'opened'
      ? prev
      : { ...prev, [String(messageId)]: 'opened' }));
    ChatDatabase.updateMessageViewOnce(messageId, {
      myStatus: 'opened',
      openedAt: new Date().toISOString(),
    }).catch(() => {}).finally(() => {
      DeviceEventEmitter.emit('chat:thread:update', { chatId: viewer?.chatId || null });
    });
  }, []);

  // Stream failed to load: close, keep the bubble openable, say so.
  const onViewOnceLoadError = useCallback(() => {
    setViewOnceViewer(null);
    Alert.alert('Couldn’t load', 'This media didn’t load. Tap it again to retry.');
  }, []);

  const closeViewOnceViewer = useCallback(() => setViewOnceViewer(null), []);

  // Local media viewer state
  const [localMediaViewer, setLocalMediaViewer] = useState({
    visible: false,
    uri: null,
    thumbnailUri: null,
    type: 'image',
    message: null,
    isDownloaded: false,
    // Album swipe pages: [{ uri, type, item }] + the active page index.
    albumItems: null,
    albumIndex: 0,
  });
  const localMediaViewerRef = useRef(localMediaViewer);
  localMediaViewerRef.current = localMediaViewer;
  const albumPagerRef = useRef(null);
  // Fullscreen video playback state for the Android custom control bar (see
  // VideoViewerControls). iOS uses native controls, so this stays idle there.
  const [viewerVideoStatus, setViewerVideoStatus] = useState({
    isPlaying: false, positionMillis: 0, durationMillis: 0, isLoaded: false,
  });
  const [viewerSavedToast, setViewerSavedToast] = useState(false);
  const viewerToastTimer = useRef(null);
  // Viewer save/share fetch state: large files take a while to pull from the
  // server — the download icon becomes a spinner and a center ring shows the
  // REAL byte progress until the file is local. `forIndex` pins the overlay to
  // the album page the download STARTED on — swiping to another item must not
  // carry the ring along with it.
  const [viewerDownload, setViewerDownload] = useState({ active: false, progress: 0, forIndex: null });
  // Abort function for the viewer's in-flight save/share fetch (✕ on the ring).
  const viewerDownloadCancelRef = useRef(null);

  // iOS only: a voice note uploaded by older Android builds is an MP4/AAC
  // container (.m4a) mislabelled ".aac". AVPlayer trusts the extension, parses
  // it as raw ADTS and fails (-11800 'optm'). Fetch it once and keep a ".m4a"
  // copy in the cache when the bytes say MP4 ("ftyp" at offset 4).
  const ensureIosPlayableAudio = async (uri, msg) => {
    if (Platform.OS !== 'ios' || !uri) return uri;
    const path = String(uri).split('?')[0];
    if (!/\.aac$/i.test(path)) return uri;
    try {
      const key = String(getResolvedMediaId(msg) || path.split('/').pop() || Date.now()).replace(/[^A-Za-z0-9_-]/g, '_');
      const target = `${FileSystem.cacheDirectory}voice-${key}.m4a`;
      const cached = await FileSystem.getInfoAsync(target).catch(() => null);
      if (cached?.exists && cached.size > 0) return target;

      let local = uri;
      if (/^https?:\/\//i.test(String(uri))) {
        const tmp = `${FileSystem.cacheDirectory}voice-${key}.aac`;
        const res = await FileSystem.downloadAsync(String(uri), tmp);
        if (res?.status && (res.status < 200 || res.status >= 300)) return uri;
        local = res?.uri || tmp;
      }
      const head = await FileSystem.readAsStringAsync(local, { encoding: 'base64', position: 0, length: 12 });
      const bytes = typeof atob === 'function' ? atob(head) : '';
      if (bytes.slice(4, 8) !== 'ftyp') return local; // genuine ADTS .aac plays as-is
      await FileSystem.copyAsync({ from: local, to: target });
      return target;
    } catch (e) {
      console.warn('[audio] iOS .aac fix failed:', e?.message);
      return uri;
    }
  };

  // Media handling functions
  const verifyFileExists = async (uri) => {
    if (!uri) return false;
    // Skip http URLs — those aren't local files
    if (uri.startsWith('http://') || uri.startsWith('https://')) return false;
    try {
      const info = await FileSystem.getInfoAsync(uri);
      return info.exists;
    } catch (_) {
      return false;
    }
  };

  // onProgress?(0..1) — reports REAL byte progress while the file has to be
  // fetched from the server (large videos take a while; the viewer shows a
  // ring). Local-file hits return instantly and never call it.
  // registerCancel?(fn) — hands the caller an abort function: stops the
  // in-flight transfer, deletes the partial file, and resolveFileForOpen
  // returns null without trying further URLs.
  const resolveFileForOpen = async (msg, onProgress = null, registerCancel = null) => {
    // 1. Collect all possible local file URIs
    const candidates = [
      resolveDownloadedUri(msg),
      msg?.localUri,
      msg?.payload?.file?.uri,
      msg?.mediaUrl,
      msg?.previewUrl,
    ].filter(Boolean);

    // Deduplicate
    const uniqueCandidates = [...new Set(candidates)];

    for (const uri of uniqueCandidates) {
      if (await verifyFileExists(uri)) return uri;
    }

    console.log('📂 [resolveFileForOpen] No local file found, trying server download. Candidates tried:', uniqueCandidates);

    // 2. Try signed download URL from API first (most reliable)
    const mediaId = msg?.mediaId || msg?.serverMessageId || msg?.id;
    const fileName = msg?.mediaMeta?.fileName || msg?.payload?.file?.name || msg?.text || `file_${Date.now()}`;
    // Only strip characters that break paths/filesystems — the old
    // allowlist turned every space/unicode char into '_', mangling the
    // original filename on shares and saves.
    let safeName = fileName.replace(/[/\\:*?"<>|]/g, '_').trim();
    // Gallery save (createAssetAsync) REQUIRES a file extension — caption/
    // timestamp fallback names have none. Derive one from the media URL path,
    // else from the mime type, so the cached file is always saveable.
    if (!/\.[A-Za-z0-9]{2,5}$/.test(safeName)) {
      const urlExtMatch = uniqueCandidates
        .map((u) => /\.([A-Za-z0-9]{2,5})$/.exec(String(u || '').split('?')[0]))
        .find(Boolean);
      const ext = (urlExtMatch && urlExtMatch[1]) || extensionFromMime(getMimeType(msg)) || 'bin';
      safeName += `.${ext}`;
    }
    const dest = `${FileSystem.cacheDirectory}${safeName}`;

    // Byte-progress download (createDownloadResumable exposes progress;
    // downloadAsync doesn't). Non-2xx bodies are deleted, not returned.
    let cancelRequested = false;
    let activeResumable = null;
    if (typeof registerCancel === 'function') {
      registerCancel(() => {
        cancelRequested = true;
        try {
          const stop = activeResumable?.cancelAsync || activeResumable?.pauseAsync;
          stop?.call(activeResumable)?.catch?.(() => {});
        } catch { /* best-effort */ }
        FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
      });
    }
    const downloadWithProgress = async (url) => {
      if (cancelRequested) return null;
      const resumable = FileSystem.createDownloadResumable(url, dest, {}, (dp) => {
        if (typeof onProgress !== 'function') return;
        const written = Number(dp?.totalBytesWritten || 0);
        // Unknown size arrives as -1 (NOT 0) — `|| fallback` misses it and the
        // ring never moved. Only a POSITIVE expected size counts; otherwise
        // fall back to the known file size from the message metadata.
        const expected = Number(dp?.totalBytesExpectedToWrite);
        const total = Number.isFinite(expected) && expected > 0
          ? expected
          : Number(msg?.mediaMeta?.fileSize || msg?.payload?.file?.size || msg?.fileSize || 0);
        if (total > 0 && written >= 0) {
          try { onProgress(Math.max(0, Math.min(1, written / total))); } catch { /* UI only */ }
        }
      });
      activeResumable = resumable;
      let result = null;
      try {
        result = await resumable.downloadAsync();
      } catch (e) {
        if (cancelRequested) return null;
        throw e;
      } finally {
        activeResumable = null;
      }
      if (cancelRequested) {
        try { await FileSystem.deleteAsync(result?.uri || dest, { idempotent: true }); } catch { /* best-effort */ }
        return null;
      }
      const httpStatus = Number(result?.status || 0);
      if (httpStatus && (httpStatus < 200 || httpStatus >= 300)) {
        try { await FileSystem.deleteAsync(result?.uri || dest, { idempotent: true }); } catch { /* best-effort */ }
        return null;
      }
      return result;
    };

    if (mediaId && isConnected) {
      try {
        const signedResponse = await mediaDownloadSigned(mediaId);
        const responseData = signedResponse?.data?.data || signedResponse?.data || signedResponse || {};
        const signedUrl =
          responseData?.downloadUrl ||
          responseData?.url ||
          responseData?.mediaUrl ||
          responseData?.previewUrl || null;
        if (signedUrl && (signedUrl.startsWith('http://') || signedUrl.startsWith('https://'))) {
          const result = await downloadWithProgress(toSecureMediaUri(signedUrl));
          if (result?.uri && await verifyFileExists(result.uri)) {
            console.log('✅ [resolveFileForOpen] Downloaded via signed URL');
            return result.uri;
          }
        }
      } catch (signedErr) {
        console.warn('Signed download failed:', signedErr?.message);
      }
    }

    // 3. Try direct server URLs as last resort
    const serverUrls = uniqueCandidates.filter(u => u && (u.startsWith('http://') || u.startsWith('https://')));
    // Also check deeper payload fields
    const extraUrls = [
      msg?.serverMediaUrl,
      msg?.payload?.mediaUrl,
      msg?.mediaMeta?.mediaUrl,
    ].filter(u => u && (u.startsWith('http://') || u.startsWith('https://')));
    const allServerUrls = [...new Set([...serverUrls, ...extraUrls])];

    for (const url of allServerUrls) {
      if (cancelRequested) break;
      try {
        const result = await downloadWithProgress(toSecureMediaUri(url));
        if (result?.uri && await verifyFileExists(result.uri)) {
          console.log('✅ [resolveFileForOpen] Downloaded via direct URL');
          return result.uri;
        }
      } catch (_) {}
    }

    return null;
  };

  // ── MIME / extension helpers ──
  const getMimeType = (msg) => {
    return msg?.mimeType || msg?.mediaMeta?.mimeType || msg?.payload?.file?.type || msg?.mediaMeta?.type || 'application/octet-stream';
  };

  const extensionFromMime = (mime) => {
    const m = String(mime || '').toLowerCase().split(';')[0];
    const map = {
      'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
      'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/bmp': 'bmp',
      'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
      'video/x-matroska': 'mkv', 'video/3gpp': '3gp', 'video/x-msvideo': 'avi',
      'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav',
      'audio/ogg': 'ogg', 'application/pdf': 'pdf',
    };
    if (map[m]) return map[m];
    const tail = m.split('/')[1] || '';
    return /^[a-z0-9]{2,5}$/.test(tail) ? tail : null;
  };

  // ExpoMediaLibrary.createAssetAsync rejects paths without an extension
  // ("Could not get the file's extension"). Files cached before the dest-name
  // fix (or named from a caption) can be extension-less — copy those to a
  // properly-suffixed cache name before handing them to the gallery.
  const ensureSaveableFileUri = async (uri, msg) => {
    if (!uri) return null;
    const bare = String(uri).split('?')[0];
    if (/\.[A-Za-z0-9]{2,5}$/.test(bare)) return uri;
    const nameExt = /\.([A-Za-z0-9]{2,5})$/.exec(String(msg?.mediaMeta?.fileName || ''));
    const typeExt = isVideoMessage(msg) ? 'mp4'
      : (msg?.type === 'image' || msg?.mediaType === 'image' || msg?.mediaType === 'photo') ? 'jpg'
      : null;
    const ext = (nameExt && nameExt[1]) || extensionFromMime(getMimeType(msg)) || typeExt || 'bin';
    // Keep the ORIGINAL basename when we know it — the old `save_<epoch>` name
    // put a synthetic name on every gallery/share copy of the file.
    const origBase = String(msg?.mediaMeta?.fileName || '')
      .replace(/\.[A-Za-z0-9]{2,8}$/, '')
      .replace(/[^\w .()-]/g, '_')
      .trim();
    const dest = `${FileSystem.cacheDirectory}${origBase || `save_${Date.now()}`}.${ext}`;
    await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    await FileSystem.copyAsync({ from: uri, to: dest });
    return dest;
  };

  // Share/save must present the file under its ORIGINAL name — the download
  // cache names files by mediaId/caption, and share sheets carry the on-disk
  // name. Copies to a cache file named after mediaMeta.fileName when needed.
  const withOriginalName = async (uri, msg) => {
    try {
      const original = String(msg?.mediaMeta?.fileName || msg?.payload?.file?.name || '').trim();
      if (!uri || !original) return uri;
      const safe = original.replace(/[/\\:*?"<>|]/g, '_');
      if (String(uri).split('/').pop() === safe) return uri;
      const dest = `${FileSystem.cacheDirectory}${safe}`;
      await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
      await FileSystem.copyAsync({ from: uri, to: dest });
      return dest;
    } catch {
      return uri;
    }
  };

  const isAudioMime = (mime) => {
    if (!mime) return false;
    const m = mime.toLowerCase();
    return m.startsWith('audio/') || ['application/ogg'].includes(m);
  };

  const isDocumentMime = (mime) => {
    if (!mime) return false;
    const m = mime.toLowerCase();
    return m === 'application/pdf' ||
      m === 'application/msword' ||
      m === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      m === 'application/vnd.ms-excel' ||
      m === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      m === 'application/vnd.ms-powerpoint' ||
      m === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
      m === 'text/plain' ||
      m === 'application/zip' ||
      m === 'application/x-rar-compressed' ||
      m === 'application/rtf';
  };

  const getExtFromName = (name) => {
    if (!name) return '';
    return (name.split('.').pop() || '').toLowerCase();
  };

  const isAudioByExtension = (name) => {
    const ext = getExtFromName(name);
    return ['mp3', 'wav', 'aac', 'm4a', 'ogg', 'flac', 'wma', 'opus', 'amr', '3gp'].includes(ext);
  };

  // ── In-app audio player ──
  const stopCurrentAudio = useCallback(async () => {
    try {
      if (audioSoundRef.current) {
        await audioSoundRef.current.stopAsync();
        await audioSoundRef.current.unloadAsync();
      }
    } catch (_) {}
    audioSoundRef.current = null;
    setPlayingAudioId(null);
    setAudioPlaybackStatus({});
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (audioSoundRef.current) {
        audioSoundRef.current.stopAsync().catch(() => {});
        audioSoundRef.current.unloadAsync().catch(() => {});
      }
    };
  }, []);

  const handlePlayAudio = useCallback(async (msg) => {
    const msgKey = msg?.serverMessageId || msg?.id || msg?.tempId;

    // If same audio is playing, toggle pause/play
    if (playingAudioId === msgKey && audioSoundRef.current) {
      const status = await audioSoundRef.current.getStatusAsync();
      if (status.isPlaying) {
        await audioSoundRef.current.pauseAsync();
        return;
      }
      // If finished, replay from start
      if (status.didJustFinish || status.positionMillis >= status.durationMillis) {
        await audioSoundRef.current.setPositionAsync(0);
      }
      await audioSoundRef.current.playAsync();
      return;
    }

    // Stop previous audio
    await stopCurrentAudio();

    // Resolve URI. For received notes we STREAM from the remote URL when the
    // file isn't downloaded yet (WhatsApp-style) instead of blocking on a full
    // download — expo-av plays remote https progressively.
    const isSender = isOutgoingMessage(msg, currentUserId);
    let uri = null;

    if (isSender) {
      uri = msg?.localUri || msg?.payload?.file?.uri || resolveDownloadedUri(msg) || toSecureMediaUri(msg?.mediaUrl) || msg?.mediaUrl;
    } else {
      // Prefer an already-downloaded local file (instant + offline); otherwise
      // stream straight from the secure remote URL.
      uri = resolveDownloadedUri(msg) || msg?.localUri || toSecureMediaUri(msg?.mediaUrl);
      if (!uri) {
        // No remote URL either — fall back to the download-then-open path.
        uri = await resolveFileForOpen(msg);
      }
    }

    // Saved copy deleted from the device → stream / re-fetch from the server.
    if (uri && !/^https?:\/\//i.test(String(uri)) && !(await verifyFileExists(uri))) {
      uri = toSecureMediaUri(msg?.mediaUrl) || (await resolveFileForOpen(msg));
    }

    if (!uri) {
      showMediaUnavailable({ reason: 'audio-unavailable' });
      return;
    }

    try {
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: false,
        playsInSilentModeIOS: true,
        staysActiveInBackground: false,
      });

      // Old Android voice notes are MP4/AAC files named ".aac"; AVPlayer goes
      // by the extension and fails on them (-11800 'optm'). Play a ".m4a" copy.
      uri = await ensureIosPlayableAudio(uri, msg);

      const { sound } = await Audio.Sound.createAsync(
        { uri },
        // progressUpdateIntervalMillis 60ms → the waveform playhead advances
        // smoothly (default is ~500ms, which looks choppy/jumpy while playing).
        { shouldPlay: true, progressUpdateIntervalMillis: 60 },
        (status) => {
          if (status.isLoaded) {
            setAudioPlaybackStatus({
              isPlaying: status.isPlaying,
              positionMillis: status.positionMillis || 0,
              durationMillis: status.durationMillis || 0,
              didJustFinish: status.didJustFinish,
            });
            if (status.didJustFinish) {
              setPlayingAudioId(null);
            }
          }
        }
      );

      audioSoundRef.current = sound;
      setPlayingAudioId(msgKey);
    } catch (err) {
      console.error('Audio playback error:', err);
      // Streaming the stored link failed — usually an expired presigned URL
      // (they live ~1h). Download it instead (that path asks the server for a
      // fresh link) and play the local copy. handleDownloadMedia raises the
      // "Couldn't download" dialog itself only when the server can't serve it.
      if (!isSender && /^https?:\/\//i.test(String(uri || ''))) {
        try {
          const local = await handleDownloadMediaRef.current?.(msg);
          if (local) {
            const playable = await ensureIosPlayableAudio(local, msg);
            const { sound } = await Audio.Sound.createAsync(
              { uri: playable },
              { shouldPlay: true, progressUpdateIntervalMillis: 60 },
              (status) => {
                if (status.isLoaded) {
                  setAudioPlaybackStatus({
                    isPlaying: status.isPlaying,
                    positionMillis: status.positionMillis || 0,
                    durationMillis: status.durationMillis || 0,
                    didJustFinish: status.didJustFinish,
                  });
                  if (status.didJustFinish) setPlayingAudioId(null);
                }
              }
            );
            audioSoundRef.current = sound;
            setPlayingAudioId(msgKey);
            return;
          }
        } catch (retryErr) {
          console.warn('Audio download-then-play failed:', retryErr?.message || retryErr);
        }
        setPlayingAudioId(null);
        return;
      }
      showMediaUnavailable({ reason: 'audio-play-failed' });
      setPlayingAudioId(null);
    }
  }, [playingAudioId, currentUserId, stopCurrentAudio]);

  const handleSeekAudio = useCallback(async (ratio) => {
    if (!audioSoundRef.current) return;
    try {
      const status = await audioSoundRef.current.getStatusAsync();
      if (status.isLoaded && status.durationMillis > 0) {
        const position = Math.floor(ratio * status.durationMillis);
        await audioSoundRef.current.setPositionAsync(position);
      }
    } catch (_) {}
  }, []);

  // ── Document opener (external app chooser) ──
  const openDocumentWithChooser = async (uri, msg) => {
    const mimeType = getMimeType(msg);

    if (Platform.OS === 'android') {
      try {
        // Convert file:// URI to content:// URI for Android app chooser
        // getContentUriAsync is available in both legacy and non-legacy expo-file-system
        let contentUri = uri;
        if (uri.startsWith('file://') && FileSystem.getContentUriAsync) {
          contentUri = await FileSystem.getContentUriAsync(uri);
        }
        await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
          data: contentUri,
          flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
          type: mimeType,
        });
        return;
      } catch (err) {
        console.warn('IntentLauncher failed:', err?.message);
        // Fallback: try Sharing which also opens app chooser on Android
        try {
          if (await Sharing.isAvailableAsync()) {
            await Sharing.shareAsync(uri, { mimeType, UTI: mimeType, dialogTitle: 'Open with' });
            return;
          }
        } catch (_) {}
        Alert.alert('No app found', 'No app found to open this document. Please install a compatible viewer.');
      }
    } else {
      // iOS: Sharing presents Quick Look / app chooser
      try {
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(uri, { mimeType, dialogTitle: 'Open' });
          return;
        }
      } catch (_) {}
      try {
        await Linking.openURL(uri);
      } catch (_) {
        Alert.alert('No app found', 'No app found to open this document.');
      }
    }
  };

  const openFileWithSharing = async (uri, msg) => {
    const mimeType = getMimeType(msg);
    if (await Sharing.isAvailableAsync()) {
      await Sharing.shareAsync(uri, { mimeType, dialogTitle: 'Open' });
    } else {
      await Linking.openURL(uri);
    }
  };

  // Resolve a local file URI for a message (sender or receiver)
  const resolveLocalFileUri = async (msg) => {
    const isSenderMsg = isOutgoingMessage(msg, currentUserId);
    if (isSenderMsg) {
      const directUris = [
        msg?.localUri,
        msg?.payload?.file?.uri,
        resolveDownloadedUri(msg),
        msg?.mediaUrl,
        msg?.previewUrl,
      ].filter(u => u && !u.startsWith('http://') && !u.startsWith('https://'));

      for (const uri of directUris) {
        if (await verifyFileExists(uri)) return uri;
      }
    }
    // Full resolve with download fallback
    return await resolveFileForOpen(msg);
  };

  const handleShareMedia = async (msg) => {
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

      const mime = getMimeType(msg);
      const fileName = msg?.mediaMeta?.fileName || msg?.payload?.file?.name || msg?.text || '';
      const msgType = String(msg?.type || msg?.mediaType || '').toLowerCase();

      // ── Audio: play in-app ──
      if (msgType === 'audio' || isAudioMime(mime) || isAudioByExtension(fileName)) {
        await handlePlayAudio(msg);
        return;
      }

      // ── Document / File: open with external app chooser ──
      if (msgType === 'file' || msgType === 'document' || isDocumentMime(mime)) {
        const localUri = await resolveLocalFileUri(msg);
        if (!localUri) {
          (isConnected ? showMediaUnavailable({ reason: 'file-unavailable' }) : Alert.alert('Offline', 'Connect to the internet to download this file.'));
          return;
        }
        await openDocumentWithChooser(await withOriginalName(localUri, msg), msg);
        return;
      }

      // ── All other media (images, videos, etc.): use sharing ──
      const localUri = await resolveLocalFileUri(msg);
      if (!localUri) {
        (isConnected ? showMediaUnavailable({ reason: 'file-unavailable' }) : Alert.alert('Offline', 'Connect to the internet to download this file.'));
        return;
      }
      await openFileWithSharing(await withOriginalName(localUri, msg), msg);
    } catch (error) {
      console.error('Error sharing media:', error);
      showMediaUnavailable({ reason: 'file-open-failed' });
    }
  };

  const handleSaveToGallery = async (msg) => {
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const localUri = await resolveFileForOpen(msg);

      if (!localUri) {
        (isConnected ? showMediaUnavailable({ reason: 'file-unavailable' }) : Alert.alert('Offline', 'Connect to the internet to download this file.'));
        return;
      }

      // Already granted → no dialog. Denied earlier (startup included) → asks again
      // here; permanently denied → offers Settings.
      const photosOk = await ensurePermission(PERMISSION_IDS.PHOTOS, {
        purpose: 'Allow photo access to save this file to your gallery.',
      });
      if (!photosOk) return;

      // Same album + same dialog-free path as an auto-download save, so a manual
      // save never raises Android's "Allow … to modify this photo?" prompt and
      // lands where the auto-saved media already lives.
      rememberGalleryAsset(msg, await saveAssetToAlbum(
        await ensureSaveableFileUri(localUri, msg),
        (msg?.type || '').toLowerCase() === 'video' ? 'TalksTry Video' : 'TalksTry Images',
      ));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    } catch (error) {
      console.error('Error saving to library:', error);
    }
  };

  // ── Save a downloaded document straight into the user's device storage ──
  // Android: writes into a user-granted folder (Downloads picker shown ONCE,
  // the grant is persisted and reused). iOS has no public Downloads folder —
  // the share sheet ("Save to Files") is the platform-standard save.
  const DOC_SAVE_DIR_KEY = 'doc-save-dir-uri';
  const saveDocumentToDevice = async (msg, localUri) => {
    try {
      const fileName = msg?.mediaMeta?.fileName || msg?.payload?.file?.name || msg?.text || `file-${Date.now()}`;
      const mime = getMimeType(msg) || 'application/octet-stream';
      if (Platform.OS !== 'android') {
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(await withOriginalName(localUri, msg), { mimeType: mime, UTI: mime, dialogTitle: 'Save file' });
        }
        return true;
      }
      const SAF = FileSystem.StorageAccessFramework;
      const writeInto = async (dirUri) => {
        const base64 = await FileSystem.readAsStringAsync(localUri, { encoding: FileSystem.EncodingType.Base64 });
        const dest = await SAF.createFileAsync(dirUri, fileName, mime);
        await FileSystem.writeAsStringAsync(dest, base64, { encoding: FileSystem.EncodingType.Base64 });
      };
      let dirUri = await AsyncStorage.getItem(DOC_SAVE_DIR_KEY);
      if (dirUri) {
        try {
          await writeInto(dirUri);
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          return true;
        } catch (e) {
          // Grant revoked / folder deleted — fall through to a fresh pick.
          await AsyncStorage.removeItem(DOC_SAVE_DIR_KEY);
          dirUri = null;
        }
      }
      const perm = await SAF.requestDirectoryPermissionsAsync();
      if (!perm.granted) return false;
      await AsyncStorage.setItem(DOC_SAVE_DIR_KEY, perm.directoryUri);
      await writeInto(perm.directoryUri);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      return true;
    } catch (error) {
      console.error('Error saving document to device:', error);
      return false;
    }
  };

  const handleDeleteMedia = async (msg) => {
    Alert.alert(
      'Delete Media',
      'Are you sure you want to delete this media from your device?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            try {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
              const messageKey = getMessageKey(msg);
              const mediaKeys = getMediaKeyCandidates(msg);
              const localUri = resolveDownloadedUri(msg);
              
              if (localUri) {
                await FileSystem.deleteAsync(localUri, { idempotent: true });

                const localStorageService = (await import('../../services/LocalStorageService')).default;
                await Promise.all(mediaKeys.map((key) => localStorageService.removeDownloadedMedia(key).catch(() => {})));
                await localStorageService.removeDownloadedMedia(messageKey).catch(() => {});
                await markMediaRemovedLocally([...mediaKeys, messageKey]);
                
                Alert.alert('Success', 'Media deleted from device');
              }
            } catch (error) {
              console.error('Error deleting media:', error);
              Alert.alert('Error', 'Failed to delete media');
            }
          }
        }
      ]
    );
  };

  // IMPROVED: Enhanced download function with better persistence
  const handleDownloadWithPersistence = async (msg) => {
    try {
      // Deleted from the device/gallery → WhatsApp's "Couldn't download" dialog, never a
      // silent re-download (PRODUCT RULE, user-confirmed twice — do not "retry the server
      // copy" here). A stale iOS container path is NOT "gone": it is re-based by
      // verifyMediaPaths / openMediaViewer before it can be marked.
      // Server said the file can never be served (SQLite V18): its reason wins over
      // the device-deleted wording, matching the "File unavailable" overlay. Neither
      // path ever re-downloads.
      if (String(msg?.mediaStatus || '') === 'unavailable') {
        showMediaUnavailable({ reason: 'server-unavailable', unavailableReason: msg?.mediaUnavailableReason || null });
        return null;
      }
      if (isMediaGone(msg)) {
        showMediaUnavailable({ reason: 'deleted-from-device' });
        return null;
      }
      // Offline: no blocking alert — the download waits for the network and
      // starts by itself when it's back (ring keeps spinning, like WhatsApp).

      // First check if already downloaded
      const existingUri = resolveDownloadedUri(msg);
      if (existingUri) {
        // Documents have no in-app viewer — hand the uri back to the caller
        // (file tap auto-saves it to the device) instead of the image viewer.
        const t = String(msg?.type || msg?.mediaType || '').toLowerCase();
        if (t === 'file' || t === 'document') return existingUri;
        console.log('📁 Media already downloaded, opening viewer instead');
        openMediaViewer(msg, existingUri, msg.type === 'video' ? 'video' : 'image');
        return existingUri;
      }

      const mediaInfo = resolveMediaInfo(msg);
      const isMetered = ['cellular', 'mobile', 'unknown'].includes(String(networkType || '').toLowerCase());
      if (isMetered && mediaInfo.mediaSize > LARGE_DOWNLOAD_BYTES) {
        const proceed = await new Promise((resolve) => {
          Alert.alert(
            'Large download on mobile data',
            `This media is ${mediaInfo.sizeLabel}. Continue downloading?`,
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Download', onPress: () => resolve(true) },
            ],
            { cancelable: true }
          );
        });

        if (!proceed) return;
      }

      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      
      // Show downloading state
      // The actual download happens in handleDownloadMedia from useChatLogic
      const localUri = await handleDownloadMedia(msg);

      const downloadedUri = localUri || resolveDownloadedUri(msg);

      if (downloadedUri) {
        console.log('✅ Media downloaded and persisted:', downloadedUri);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      return downloadedUri || null;
    } catch (error) {
      console.error('Error downloading media:', error);
      showMediaUnavailable({ reason: 'download-failed' });
      return null;
    }
  };

  const isRemoteUri = (u) => /^https?:\/\//i.test(String(u || ''));

  // Every bubble tap opens media through here. A saved copy the user deleted
  // from the device/gallery used to open the viewer on a dead file:// path
  // (black screen). Check it first: gone → fetch it again from the server;
  // that fails too → "Couldn't download".
  const openMediaViewer = (msg, uri, type = 'image', album = null) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const target = uri || resolveDownloadedUri(msg) || msg?.mediaUrl;
    if (!target || isRemoteUri(target)) {
      showMediaViewerNow(msg, target, type, album);
      return;
    }
    (async () => {
      if (await verifyFileExists(target)) {
        showMediaViewerNow(msg, target, type, album);
        return;
      }
      // Same file under a new iOS app-container path (changes on every app
      // update) — re-base before ever treating it as deleted.
      try {
        const rebased = await localStorageService.resolveExistingPath(target);
        if (rebased) {
          showMediaViewerNow(msg, rebased, type, album);
          return;
        }
      } catch { /* fall through */ }
      // The saved file is gone. Album pages fall back to their own server copy.
      const albumItem = album?.items?.[album.index || 0]?.item;
      if (albumItem && isRemoteUri(albumItem.mediaUrl)) {
        showMediaViewerNow(msg, albumItem.mediaUrl, type, album);
        return;
      }
      // The user deleted it from the device/gallery. WhatsApp: the bubble goes
      // back to its blurred "download" state and the media can't be
      // re-downloaded ("ask that it be resent") — never a silent re-download.
      markMediaGone(goneKeysFor(msg));
      showMediaUnavailable({ reason: 'deleted-from-device' });
    })();
  };

  const showMediaViewerNow = (msg, uri, type = 'image', album = null) => {
    const isDownloaded = !!resolveDownloadedUri(msg);
    // Album pages whose saved copy is gone fall back to their server URL
    // (checked lazily by the viewer's onError).
    const albumItems = album?.items?.length > 1
      ? album.items.map((pg) => (pg?.item?.mediaUrl && pg.uri === pg.item.localUri
        ? { ...pg, fallbackUri: pg.item.mediaUrl }
        : pg))
      : null;

    setLocalMediaViewer({
      visible: true,
      uri: uri || (isDownloaded ? resolveDownloadedUri(msg) : msg.mediaUrl),
      thumbnailUri: msg.mediaThumbnailUrl || msg.previewUrl,
      type: type,
      message: msg,
      isDownloaded: isDownloaded,
      albumItems,
      albumIndex: album?.index || 0,
    });
  };

  // Album viewer: the header actions (share / save) must act on the PAGE the
  // user is looking at, not the album's first item.
  const viewerActiveMessage = () => {
    const lm = localMediaViewer;
    const page = lm.albumItems?.[lm.albumIndex];
    if (!page) return lm.message;
    const it = page.item || {};
    return {
      ...(lm.message || {}),
      mediaId: it.mediaId || null,
      mediaUrl: it.mediaUrl || null,
      mediaThumbnailUrl: it.mediaThumbnailUrl || null,
      localUri: it.localUri || null,
      mediaMeta: it.mediaMeta || lm.message?.mediaMeta,
      type: page.type,
      mediaType: page.type,
    };
  };

  const viewerGoTo = (idx) => {
    const lm = localMediaViewer;
    if (!lm.albumItems || idx < 0 || idx >= lm.albumItems.length) return;
    try { albumPagerRef.current?.scrollToIndex({ index: idx, animated: true }); } catch { /* best-effort */ }
    setLocalMediaViewer((prev) => ({
      ...prev,
      albumIndex: idx,
      uri: prev.albumItems?.[idx]?.uri || prev.uri,
      type: prev.albumItems?.[idx]?.type || prev.type,
    }));
  };

  const closeLocalMediaViewer = () => {
    setLocalMediaViewer(prev => ({ ...prev, visible: false, albumItems: null, albumIndex: 0 }));
    setViewerSavedToast(false);
    setViewerVideoStatus({ isPlaying: false, positionMillis: 0, durationMillis: 0, isLoaded: false });
    if (viewerToastTimer.current) clearTimeout(viewerToastTimer.current);
  };

  // The open media can't be shown (dead local file, server copy gone, heal
  // failed): close the viewer instead of leaving it black, then explain.
  const failViewerMedia = () => {
    closeLocalMediaViewer();
    showMediaUnavailable({ reason: 'viewer-load-failed' });
  };

  // Album page failed to load: its saved copy was deleted → switch that page
  // to its server URL once; nothing left to try → "Couldn't download".
  const onAlbumPageError = (index) => {
    const page = localMediaViewer.albumItems?.[index];
    if (page?.fallbackUri && page.uri !== page.fallbackUri) {
      setLocalMediaViewer((prev) => {
        if (!prev.visible || !prev.albumItems) return prev;
        const items = prev.albumItems.map((pg, i) => (i === index ? { ...pg, uri: pg.fallbackUri } : pg));
        return { ...prev, albumItems: items, uri: prev.albumIndex === index ? page.fallbackUri : prev.uri };
      });
      return;
    }
    // The page's stored link failed (typically an expired presigned URL).
    // Download it once — that path asks the server for a fresh link — and
    // show the local copy. Only if that fails too: "Couldn't download".
    const it = page?.item || {};
    const rawId = it?.mediaId;
    const mid = rawId && typeof rawId === 'object' ? String(rawId.$oid || rawId._id || rawId.id || '') : String(rawId || '');
    if (page && !page.healTried && mid) {
      setLocalMediaViewer((prev) => {
        if (!prev.visible || !prev.albumItems) return prev;
        const items = prev.albumItems.map((pg, i) => (i === index ? { ...pg, healTried: true } : pg));
        return { ...prev, albumItems: items };
      });
      const parent = localMediaViewer.message || {};
      mediaService.downloadToLocal({
        mediaId: mid,
        chatId: parent.chatId || chatData?.chatId || chatData?._id || null,
        messageType: it?.fileCategory || page.type || 'image',
        filename: it?.mediaMeta?.fileName || mid,
        mediaUrl: it?.mediaUrl || null,
        messageId: parent.serverMessageId || parent.id || parent.messageId || null,
        groupId: parent.groupId || null,
        expectedSize: Number(it?.mediaMeta?.fileSize || 0) || null,
        expectedHash: it?.mediaMeta?.contentHash || null,
      }).then(async (localPath) => {
        if (!localPath) throw new Error('no file');
        try {
          await localStorageService.upsertMediaFile({ mediaId: mid, id: mid, chatId: parent.chatId || chatData?.chatId || chatData?._id || null, localPath, messageType: it?.fileCategory || page.type || 'image' });
        } catch { /* viewer can still show it */ }
        setLocalMediaViewer((prev) => {
          if (!prev.visible || !prev.albumItems) return prev;
          const items = prev.albumItems.map((pg, i) => (i === index
            ? { ...pg, uri: localPath, item: { ...(pg.item || {}), localUri: localPath } }
            : pg));
          return { ...prev, albumItems: items, uri: prev.albumIndex === index ? localPath : prev.uri };
        });
      }).catch(() => {
        // Close only if the user is still on the broken page.
        const cur = localMediaViewerRef.current;
        if (cur?.visible && cur?.albumIndex === index) failViewerMedia();
      });
      return;
    }
    failViewerMedia();
  };

  // ── Fullscreen video controls (Android custom bar) ──
  // Playback status from the <Video> feeds the seek bar / play-pause icon.
  const onViewerVideoStatus = useCallback((status) => {
    if (!status?.isLoaded) {
      setViewerVideoStatus((s) => (s.isLoaded ? { isPlaying: false, positionMillis: 0, durationMillis: 0, isLoaded: false } : s));
      return;
    }
    setViewerVideoStatus({
      isPlaying: !!status.isPlaying,
      positionMillis: Number(status.positionMillis || 0),
      durationMillis: Number(status.durationMillis || 0),
      isLoaded: true,
    });
  }, []);

  const viewerTogglePlay = useCallback(async () => {
    const ref = videoRefs.current[localMediaViewer.uri];
    if (!ref) return;
    try {
      const st = await ref.getStatusAsync();
      if (st?.isLoaded && st.isPlaying) await ref.pauseAsync();
      else await ref.playAsync();
    } catch { /* best-effort */ }
  }, [localMediaViewer.uri]);

  const viewerSeek = useCallback(async (targetRatio) => {
    const ref = videoRefs.current[localMediaViewer.uri];
    if (!ref) return;
    try {
      const st = await ref.getStatusAsync();
      const dur = Number(st?.durationMillis || 0);
      if (dur > 0) {
        const pos = Math.max(0, Math.min(dur, Math.round(targetRatio * dur)));
        // Optimistically move the bar to the seeked spot RIGHT NOW. Without this
        // the control cleared its drag ratio on release and snapped back to the
        // last reported (stale) position until the next status update arrived —
        // the "seek jumps backward then forward" glitch. The real status update
        // then confirms this position a beat later.
        setViewerVideoStatus((s) => ({ ...s, positionMillis: pos, durationMillis: dur }));
        await ref.setPositionAsync(pos);
      }
    } catch { /* best-effort */ }
  }, [localMediaViewer.uri]);

  // Scroll handling
  const handleScroll = (event) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const offsetY = Math.max(0, contentOffset?.y || 0);
    walkProbeRef.current.offset = offsetY;
    walkProbeRef.current.viewH = layoutMeasurement?.height || walkProbeRef.current.viewH;
    const maxOffset = Math.max(0, (contentSize?.height || 0) - (layoutMeasurement?.height || 0));
    // In a focus window offset 0 is NOT the newest message.
    const nearLatest = offsetY <= 80 && !focusAnchorRef.current;
    // Growth itself waits for the scroll to come to rest (focusExpandIfIdle).
    if (focusAnchorRef.current && offsetY > FOCUS_EXPAND_AT_PX) focusExpandPendingRef.current = 0;
    const nearOldest = maxOffset > 0 ? (maxOffset - offsetY) <= 60 : true;
    const shouldShowScroll = !nearLatest;
    const prev = lastScrollStateRef.current;

    if (prev.isAtLatest !== nearLatest) {
      setIsAtLatest(nearLatest);
      lastScrollStateRef.current.isAtLatest = nearLatest;
    }

    if (prev.showScrollButton !== shouldShowScroll) {
      setShowScrollButton(shouldShowScroll);
      lastScrollStateRef.current.showScrollButton = shouldShowScroll;
    }

    if (prev.isAtTop !== nearOldest) {
      setIsAtTop(nearOldest);
      lastScrollStateRef.current.isAtTop = nearOldest;
    }

    if (nearLatest) {
      setNewMessagesCount(0);
    }
  };

  const handleScrollBeginDrag = useCallback(() => {
    isUserScrollingRef.current = true;
    if (focusAnchorRef.current) focusUserScrolledRef.current = true;
    showStickyDateBadge();
  }, [showStickyDateBadge]);

  // Grow the focus window only while the list is at rest near its newest edge:
  // Android's fling overscroller overwrites the position correction
  // (maintainVisibleContentPosition) made mid-momentum, which jumped the view.
  const focusExpandIfIdle = useCallback(() => {
    if (!focusAnchorRef.current || isUserScrollingRef.current) return;
    if ((walkProbeRef.current.offset || 0) > FOCUS_EXPAND_AT_PX) return;
    expandFocusRef.current?.();
  }, []);
  const handleScrollEndDrag = useCallback(() => {
    isUserScrollingRef.current = false;
    hideStickyDateBadge(950);
    // No momentum after the drag → at rest now.
    if (focusAnchorRef.current) setTimeout(focusExpandIfIdle, 160);
  }, [hideStickyDateBadge, focusExpandIfIdle]);

  const handleMomentumScrollBegin = useCallback(() => {
    isUserScrollingRef.current = true;
    showStickyDateBadge();
  }, [showStickyDateBadge]);

  const handleMomentumScrollEnd = useCallback(() => {
    isUserScrollingRef.current = false;
    hideStickyDateBadge(950);
    if (focusAnchorRef.current) setTimeout(focusExpandIfIdle, 60);
  }, [hideStickyDateBadge, focusExpandIfIdle]);

  const handleScrollToLatest = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (focusAnchorRef.current) {
      // Leave the focus window: whole list, then the newest row (no animation
      // across the rows that were just put back).
      focusAnchorRef.current = null;
      setFocusAnchorId(null);
      requestAnimationFrame(() => flatListRef?.current?.scrollToOffset?.({ offset: 0, animated: false }));
      setTimeout(() => flatListRef?.current?.scrollToOffset?.({ offset: 0, animated: false }), 120);
    } else {
      flatListRef?.current?.scrollToOffset?.({ offset: 0, animated: true });
    }
    setNewMessagesCount(0);
  };

  const onViewableItemsChanged = useRef(({ viewableItems }) => {
    const list = viewableItems || [];
    {
      // Visible index range for the far-row scroll walk (scrollToRowReliably).
      let vMin = -1; let vMax = -1;
      for (let i = 0; i < list.length; i += 1) {
        const ix = list[i]?.index;
        if (typeof ix !== 'number') continue;
        if (vMin < 0 || ix < vMin) vMin = ix;
        if (ix > vMax) vMax = ix;
      }
      const probe = walkProbeRef.current;
      probe.vMin = vMin; probe.vMax = vMax; probe.at = Date.now();
    }
    const visibleIds = [];
    const nextVisibleMap = {};

    list.forEach(({ item }) => {
      const id = getMessageKey(item);
      if (!id) return;
      visibleIds.push(id);
      nextVisibleMap[id] = true;
    });

    const prevMap = visibleMapRef.current;
    const prevKeys = Object.keys(prevMap);
    const nextKeys = Object.keys(nextVisibleMap);
    const mapChanged = prevKeys.length !== nextKeys.length || nextKeys.some((key) => !prevMap[key]);
    // These two used to be React STATE read only by effects — every
    // viewability change (each new message, each temp→server id swap) re-rendered
    // the whole ChatScreen twice for nothing on screen. They are side effects,
    // so they run directly (deferred out of the list callback) via refs.
    if (mapChanged) {
      visibleMapRef.current = nextVisibleMap;
      setTimeout(() => { try { primeVisibleThumbnailsRef.current?.(); } catch {} }, 0);
      const visibleItems = list.map((e) => e?.item).filter(Boolean);
      setTimeout(() => { try { autoCatchUpVisibleRef.current?.(visibleItems); } catch {} }, 0);
    }

    if (visibleIds.length > 0) {
      const nextSignature = visibleIds.join('|');
      if (pendingVisibleReadSignatureRef.current !== nextSignature) {
        pendingVisibleReadSignatureRef.current = nextSignature;
        setTimeout(() => { try { markVisibleIncomingAsReadRef.current?.(visibleIds); } catch {} }, 0);
      }
    }

    let topVisibleEntry = null;
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      if (typeof entry?.index !== 'number') continue;
      if (!topVisibleEntry || entry.index > topVisibleEntry.index) {
        topVisibleEntry = entry;
      }
    }

    const topVisible = topVisibleEntry?.item;
    if (topVisible && topVisibleEntry && topVisibleEntry.index !== topVisibleIndexRef.current) {
      topVisibleIndexRef.current = topVisibleEntry.index;
      const nextLabel = getFloatingDateLabel(getMessageDateKey(topVisible));
      setStickyDateLabel((prevLabel) => (prevLabel === nextLabel ? prevLabel : nextLabel));
      if (isUserScrollingRef.current) {
        showStickyDateBadge();
      }
    }
  }).current;

  // Latest callbacks for the (stable, ref-held) viewability handler above.
  markVisibleIncomingAsReadRef.current = markVisibleIncomingAsRead;
  primeVisibleThumbnailsRef.current = () => {
    const visibleMap = visibleMapRef.current || {};
    (messagesRef.current || []).forEach((msg) => {
      if (visibleMap[getMessageKey(msg)] && isMediaType(msg)) {
        primeThumbnailCacheForMessage(msg).catch(() => {});
      }
    });
  };

  // A visible media row whose URL arrives later still gets its thumbnail primed
  // (this ran on every messages change before, too) — an effect, not a render.
  useEffect(() => {
    primeVisibleThumbnailsRef.current?.();
  }, [messages]);

  // Populate text input when entering edit mode
  useEffect(() => {
    if (editingMessage) {
      handleTextChange(editingMessage.text || '');
    }
  }, [editingMessage]);

  const emojiSectionsMeta = useMemo(() => ([
    { key: 'recent', label: 'Recent', icon: 'time-outline' },
    { key: 'smileys', label: 'Smileys', icon: 'happy-outline' },
    { key: 'gestures', label: 'Gestures', icon: 'hand-left-outline' },
    { key: 'animals', label: 'Animals & Nature', icon: 'paw-outline' },
    { key: 'food', label: 'Food', icon: 'pizza-outline' },
    { key: 'activities', label: 'Activities', icon: 'football-outline' },
    { key: 'travel', label: 'Travel', icon: 'airplane-outline' },
    { key: 'objects', label: 'Objects', icon: 'bulb-outline' },
    { key: 'symbols', label: 'Symbols', icon: 'heart-outline' },
  ]), []);

  const activeEmojiList = useMemo(() => {
    if (activeEmojiSection === 'recent') return recentEmojis;
    return EMOJI_SECTIONS[activeEmojiSection] || [];
  }, [activeEmojiSection, recentEmojis]);

  const handleOpenEmojiPanel = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setShowEmojiPanel((prev) => {
      if (prev) {
        // Emoji panel is open → close it and show keyboard
        chatInputRef.current?.focus();
        return false;
      } else {
        // Emoji panel is closed → dismiss keyboard and show emoji panel
        Keyboard.dismiss();
        return true;
      }
    });
  }, []);

  const handleSelectEmoji = useCallback((emoji) => {
    if (!emoji) return;
    handleTextChange(`${text || ''}${emoji}`);
    setRecentEmojis((prev) => {
      const filtered = (prev || []).filter((item) => item !== emoji);
      return [emoji, ...filtered].slice(0, 30);
    });
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [handleTextChange, text]);

  const clearRecordingInterval = useCallback(() => {
    if (audioDurationIntervalRef.current) {
      clearInterval(audioDurationIntervalRef.current);
      audioDurationIntervalRef.current = null;
    }
  }, []);

  const stopVoiceRecording = useCallback(async ({ cancel = false } = {}) => {
    try {
      clearRecordingInterval();
      // Stop recording animations
      if (recPulseAnim._pulseRef) { recPulseAnim._pulseRef.stop(); recPulseAnim._pulseRef = null; }
      if (recWaveAnims._loops) { recWaveAnims._loops.forEach(l => l.stop()); recWaveAnims._loops = null; }
      recWaveAnims.forEach(a => a.setValue(0.3));
      recPulseAnim.setValue(1);
      recSlideAnim.setValue(0);
      Animated.timing(recBarAnim, { toValue: 0, duration: 200, useNativeDriver: true }).start();

      const recording = audioRecordingRef.current;
      audioRecordingRef.current = null;
      setIsRecordingAudio(false);

      if (!recording) {
        setRecordingDurationMs(0);
        return;
      }

      await recording.stopAndUnloadAsync();
      const uri = recording.getURI();
      const status = await recording.getStatusAsync();

      if (cancel || !uri) {
        setRecordingDurationMs(0);
        if (uri) {
          FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        }
        return;
      }

      const fileInfo = await FileSystem.getInfoAsync(uri);
      // HIGH_QUALITY records MPEG-4/AAC (an .m4a) on BOTH platforms. Android
      // used to label it ".aac"/audio/aac — iOS's AVPlayer then parsed the MP4
      // container as raw ADTS and failed (-11800 'optm'), so iPhones couldn't
      // play Android voice notes.
      const ext = 'm4a';
      const duration = Number(status?.durationMillis || recordingDurationMs || 0);

      setPendingMedia({
        file: {
          uri,
          name: `voice_${Date.now()}.${ext}`,
          type: 'audio/m4a',
          size: Number(fileInfo?.size || 0),
          duration,
        },
        type: 'audio',
      });
      setRecordingDurationMs(0);
    } catch (error) {
      console.error('stopVoiceRecording error', error);
      setIsRecordingAudio(false);
      setRecordingDurationMs(0);
      Alert.alert('Error', 'Unable to complete voice recording.');
    }
  }, [clearRecordingInterval, recordingDurationMs, setPendingMedia]);

  const startVoiceRecording = useCallback(async () => {
    try {
      // Same gate the call flow uses — a mic denial at startup is re-asked here.
      const micOk = await ensurePermission(PERMISSION_IDS.MICROPHONE, {
        purpose: 'Allow microphone access to record a voice message.',
      });
      if (!micOk) return;

      await Audio.setAudioModeAsync({
        allowsRecordingIOS: true,
        playsInSilentModeIOS: true,
        shouldDuckAndroid: true,
        playThroughEarpieceAndroid: false,
      });

      const recording = new Audio.Recording();
      await recording.prepareToRecordAsync(Audio.RecordingOptionsPresets.HIGH_QUALITY);
      await recording.startAsync();

      audioRecordingRef.current = recording;
      setIsRecordingAudio(true);
      setRecordingDurationMs(0);

      // Start recording animations
      recBarAnim.setValue(0);
      Animated.spring(recBarAnim, { toValue: 1, tension: 60, friction: 8, useNativeDriver: true }).start();
      // Pulse red dot
      const pulse = Animated.loop(
        Animated.sequence([
          Animated.timing(recPulseAnim, { toValue: 0.3, duration: 600, useNativeDriver: true }),
          Animated.timing(recPulseAnim, { toValue: 1, duration: 600, useNativeDriver: true }),
        ])
      );
      pulse.start();
      recPulseAnim._pulseRef = pulse;
      // Waveform bars animation
      const waveLoops = recWaveAnims.map((anim, i) => {
        const delay = i * 60;
        const duration = 300 + Math.random() * 400;
        const loop = Animated.loop(
          Animated.sequence([
            Animated.timing(anim, { toValue: 0.4 + Math.random() * 0.6, duration, delay, useNativeDriver: true }),
            Animated.timing(anim, { toValue: 0.15 + Math.random() * 0.2, duration: duration * 0.8, useNativeDriver: true }),
          ])
        );
        loop.start();
        return loop;
      });
      recWaveAnims._loops = waveLoops;

      clearRecordingInterval();
      audioDurationIntervalRef.current = setInterval(() => {
        setRecordingDurationMs((prev) => {
          const next = prev + 1000;
          if (next >= AUDIO_RECORDING_MAX_MS) {
            stopVoiceRecording({ cancel: false }).catch(() => {});
          }
          return next;
        });
      }, 1000);
    } catch (error) {
      console.error('startVoiceRecording error', error);
      Alert.alert('Error', 'Unable to start voice recording.');
      setIsRecordingAudio(false);
      clearRecordingInterval();
    }
  }, [clearRecordingInterval, stopVoiceRecording]);

  const handleSubmitInput = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setShowEmojiPanel(false);

    // Blocked accounts can't send anything — text, media, contact or voice note.
    if (amBlocked) {
      Alert.alert('Account blocked', 'Your account has been blocked by an admin. You cannot send messages.');
      return;
    }

    // Contact-block: if I blocked this peer, prompt to unblock first. If the peer
    // blocked ME, do NOT reveal it (WhatsApp parity) — the send proceeds and the
    // server silently drops it; the message just stays on a single "sent" tick.
    if (!isGroupChat && iBlockedPeer) {
      Alert.alert('You blocked this contact', 'Unblock them to send a message.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Unblock', onPress: handleUnblockFromChat },
      ]);
      return;
    }

    // Handle edit mode submission
    if (editingMessage) {
      if (text.trim()) {
        const sent = await submitEditMessage(text);
        // false = offline: keep the composer (and the typed text) in place.
        if (sent !== false) handleTextChange('');
      }
      return;
    }

    if (!text.trim() && !pendingMedia) {
      if (isRecordingAudio) {
        await stopVoiceRecording({ cancel: false });
      } else {
        await startVoiceRecording();
      }
      return;
    }
    if (pendingMedia) {
      const mediaToSend = pendingMedia;
      const caption = text.trim();
      setPendingMedia(null);
      handleTextChange('');
      if (mediaToSend.isAlbum) {
        // Multi-select → ONE WhatsApp-style album message (grid bubble)
        await sendMediaGroup({ files: mediaToSend.files, caption });
      } else {
        // Pass the typed caption through — a single photo/video used to drop it.
        await sendMedia(mediaToSend, { caption });
      }
      return;
    }
    // Extract mentions before sending (text gets cleared after send)
    const mentions = isGroupChat ? getMentionsPayload(text) : undefined;
    // Fire-and-forget: message appears instantly via optimistic UI, no need to await
    if (amBlocked) {
      Alert.alert('Account blocked', 'Your account has been blocked by an admin. You cannot send messages.');
      return;
    }
    handleSendText(mentions).catch(err => console.warn('[Send] error:', err?.message));
    if (isGroupChat) resetMentions();
  };

  // ── Reply-tap navigation (supports chain replies) ───────────────────────
  // Tapping the ↪ preview on a reply scrolls the chat to the parent and
  // flashes the highlight. Works for any depth of reply chain because each
  // ReplyBubble carries its OWN replyToMessageId — the user can keep
  // tapping back through the chain. When the parent is older than the
  // currently-loaded `messages` window, this paginates older messages in.
  // ── Open the chat AT a message ──────────────────────────────────────────
  // jumpToMessage (useChatLogic) loads the target into the list; the row then
  // renders on a later `messages` update, so the scroll + highlight waits here
  // until the target shows up (or gives up with "Message not found").
  const pendingFocusRef = useRef(null); // { id, deadline }
  // Set by onScrollToIndexFailed; the walk below reads it to know whether its
  // last attempt reached the row.
  const scrollFailRef = useRef({ index: -1, at: 0 });
  const scrollWalkTimerRef = useRef(null);
  // True while walking to a far row: the list renders a little faster. Kept
  // modest — 150-row batches made every walk step a ~1.4 s JS stall.
  const [scrollWalkBoost, setScrollWalkBoost] = useState(false);
  // Where the list is right now, for the walk's relative jumps: scroll offset +
  // viewport height (handleScroll) and the visible index range
  // (onViewableItemsChanged, with the time it last changed).
  const walkProbeRef = useRef({ offset: 0, viewH: 0, vMin: -1, vMax: -1, at: 0 });
  // True while a walk owns the scrolling: onScrollToIndexFailed must not jump
  // to its global estimate then (it would undo the walk's correction).
  const scrollWalkActiveRef = useRef(false);
  // Scroll to a row that may be hundreds of unmeasured rows away.
  //  1. scrollToIndex — works at once when the row is already measured.
  //  2. Otherwise jump to the global estimate (average row height × index).
  //  3. Then correct RELATIVE to what is on screen: visible index range and the
  //     real local row height (viewport ÷ visible rows) give the distance to
  //     the target; 2–3 hops land on it, instead of ~15 global re-estimates.
  //  4. Target visible → centre it (it is measured now), settle, done.
  // The row is looked up by id on EVERY step: the list can change mid-walk.
  const scrollToRowReliably = useCallback((rowId, onDone) => {
    if (scrollWalkTimerRef.current) clearTimeout(scrollWalkTimerRef.current);
    const indexOf = () => (messagesRef.current || []).findIndex((m) => (
      sameId(m.serverMessageId, rowId) || sameId(m.id, rowId) || sameId(m.tempId, rowId) ||
      sameId(m.clientMessageId, rowId) || sameId(m.messageId, rowId)
    ));
    const list = () => flatListRef.current;
    const center = (index) => {
      try { list()?.scrollToIndex({ index, animated: false, viewPosition: 0.5 }); return true; } catch { return false; }
    };
    const finish = () => {
      scrollWalkTimerRef.current = null;
      scrollWalkActiveRef.current = false;
      setScrollWalkBoost(false);
      if (onDone) onDone();
    };
    const settle = () => {
      // One more centring pass once the rows around the target have laid out.
      scrollWalkTimerRef.current = setTimeout(() => {
        const i = indexOf();
        if (i >= 0) center(i);
        finish();
      }, SCROLL_WALK_STEP_MS);
    };
    let step = 0;
    let lastJumpAt = 0;
    let staleWaits = 0;
    const next = () => { scrollWalkTimerRef.current = setTimeout(walk, SCROLL_WALK_STEP_MS); };
    const walk = () => {
      const index = indexOf();
      if (index < 0) { scrollWalkTimerRef.current = null; scrollWalkActiveRef.current = false; setScrollWalkBoost(false); return; }
      step += 1;
      const p = walkProbeRef.current;
      if (p.vMin >= 0 && index >= p.vMin && index <= p.vMax) { center(index); settle(); return; }
      if (step >= SCROLL_WALK_MAX_STEPS) { center(index); finish(); return; }
      const fresh = p.vMin >= 0 && p.at > lastJumpAt;
      if (!fresh && staleWaits < 2 && lastJumpAt) { staleWaits += 1; next(); return; }
      staleWaits = 0;
      if (p.vMin >= 0 && p.viewH > 0) {
        const visible = Math.max(1, p.vMax - p.vMin + 1);
        const rowH = p.viewH / visible;
        const mid = (p.vMin + p.vMax) / 2;
        const offset = Math.max(0, p.offset + (index - mid) * rowH);
        try { list()?.scrollToOffset({ offset, animated: false }); } catch {}
      } else {
        const fa = scrollFailRef.current;
        if (fa.avg > 0) { try { list()?.scrollToOffset({ offset: fa.avg * index, animated: false }); } catch {} }
      }
      lastJumpAt = Date.now();
      next();
    };
    // First try: plain scrollToIndex (measured rows land immediately).
    scrollWalkActiveRef.current = true;
    const startIndex = indexOf();
    if (startIndex < 0) { scrollWalkActiveRef.current = false; return; }
    const before = scrollFailRef.current.at;
    center(startIndex);
    scrollWalkTimerRef.current = setTimeout(() => {
      const failed = scrollFailRef.current.index === startIndex && scrollFailRef.current.at !== before;
      if (!failed) { settle(); return; }
      setScrollWalkBoost(true);
      // Global estimate first; relative hops from there.
      const fa = scrollFailRef.current;
      if (fa.avg > 0) { try { list()?.scrollToOffset({ offset: fa.avg * startIndex, animated: false }); } catch {} }
      lastJumpAt = Date.now();
      next();
    }, 60);
  }, [flatListRef]);
  useEffect(() => () => { if (scrollWalkTimerRef.current) clearTimeout(scrollWalkTimerRef.current); }, []);
  const [pendingFocusTick, setPendingFocusTick] = useState(0);
  const startPendingFocus = useCallback((id) => {
    pendingFocusRef.current = { id: String(id), deadline: Date.now() + FOCUS_RENDER_WAIT_MS };
    setPendingFocusTick((t) => t + 1);
  }, []);
  const showFocusNotFound = useCallback(() => {
    const msg = 'Message not found';
    if (Platform.OS === 'android') ToastAndroid.show(msg, ToastAndroid.SHORT);
    else Alert.alert('', msg);
  }, []);
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return undefined;
    const idx = messages.findIndex((m) => (
      sameId(m.serverMessageId, pending.id) || sameId(m.id, pending.id) ||
      sameId(m.tempId, pending.id) || sameId(m.clientMessageId, pending.id) ||
      sameId(m.messageId, pending.id)
    ));
    if (idx === -1) {
      const left = pending.deadline - Date.now();
      if (left <= 0) {
        pendingFocusRef.current = null;
        showFocusNotFound();
        return undefined;
      }
      // Re-check once the deadline passes even if `messages` stops changing.
      const t = setTimeout(() => setPendingFocusTick((n) => n + 1), Math.min(left, 500));
      return () => clearTimeout(t);
    }
    pendingFocusRef.current = null;
    const target = messages[idx];
    const key = target?.serverMessageId || target?.id || target?.tempId || target?.clientMessageId || target?.messageId;
    // Far back: show a focus window around it (fast), see focusAnchorId.
    let walkDelay = 0;
    if (idx >= FOCUS_WINDOW_MIN_INDEX) {
      const a = messages[idx - FOCUS_NEWER_ROWS];
      const aKey = a?.serverMessageId || a?.id || a?.tempId || null;
      if (aKey && aKey !== focusAnchorRef.current) {
        focusUserScrolledRef.current = false;
        focusAnchorRef.current = aKey;
        setFocusAnchorId(aKey);
        try { flatListRef.current?.scrollToOffset({ offset: 0, animated: false }); } catch {}
        walkDelay = 80; // let the windowed list render first
      }
    } else if (focusAnchorRef.current) {
      // Near the newest rows: the whole list is fast enough.
      focusAnchorRef.current = null;
      setFocusAnchorId(null);
      walkDelay = 80;
    }
    // Non-animated walk: a jump can cross hundreds of unmeasured rows; an
    // animated scroll took seconds and the highlight expired before it arrived.
    const highlight = () => {
      if (!key) return;
      if (replyHighlightTimer.current) clearTimeout(replyHighlightTimer.current);
      setReplyHighlightId(key);
      replyHighlightTimer.current = setTimeout(() => {
        setReplyHighlightId(null);
        replyHighlightTimer.current = null;
      }, 3000);
    };
    // Highlight once the walk has arrived, so the user actually sees it.
    if (walkDelay) setTimeout(() => scrollToRowReliably(key || pending.id, highlight), walkDelay);
    else requestAnimationFrame(() => scrollToRowReliably(key || pending.id, highlight));
    return undefined;
  }, [messages, pendingFocusTick, showFocusNotFound, scrollToRowReliably]);

  // Route params `focusMessageId` (+ optional `focusSeq`): open the chat at that
  // message. Runs once per
  // id, after the chat's first load, then clears the param so coming back to
  // this screen doesn't jump again.
  const focusParamId = route?.params?.focusMessageId ? String(route.params.focusMessageId) : null;
  const focusParamSeq = Number(route?.params?.focusSeq) > 0 ? Number(route.params.focusSeq) : null;
  const focusHandledRef = useRef(null);
  useEffect(() => {
    if (!focusParamId || !activeChatId || isLoadingInitial || !jumpToMessage) return;
    if (focusHandledRef.current === focusParamId) return;
    focusHandledRef.current = focusParamId;
    try { navigation.setParams({ focusMessageId: undefined, focusSeq: undefined }); } catch {}
    (async () => {
      const found = await jumpToMessage({ messageId: focusParamId, seq: focusParamSeq });
      if (found) startPendingFocus(focusParamId);
      else showFocusNotFound();
    })();
  }, [focusParamId, focusParamSeq, activeChatId, isLoadingInitial, jumpToMessage, startPendingFocus, showFocusNotFound, navigation]);

  // Route param `openSearch` (Step 28: the Search button on contact / group
  // info): open this chat's search bar once, then clear the param.
  const openSearchParam = route?.params?.openSearch ? String(route.params.openSearch) : null;
  const openSearchHandledRef = useRef(null);
  const searchInputRef = useRef(null);
  useEffect(() => {
    if (!openSearchParam || !activeChatId) return;
    if (openSearchHandledRef.current === openSearchParam) return;
    openSearchHandledRef.current = openSearchParam;
    try { navigation.setParams({ openSearch: undefined }); } catch {}
    setShowMenu(false);
    setShowSearchBar(true);
    // Coming back from an info screen the composer can take the focus during
    // the transition: hand it to the search box once the screen has settled.
    // (No cleanup: clearing the param re-runs this effect, and that must not
    // cancel the focus.)
    setTimeout(() => { try { searchInputRef.current?.focus(); } catch {} }, 450);
  }, [openSearchParam, activeChatId, navigation]);

  // ── In-chat search (server) + Go to date ────────────────────────────────
  // Results are their own list (useChatSearch) — the chat's `messages` are never
  // replaced. Picking a result jumps the chat to it like open-at-message.
  const searchServerChatId = isGroupChat
    ? (chatData?.groupId || chatData?.group?._id || activeChatId)
    : activeChatId;
  const getLoadedMessagesForSearch = useCallback(() => messagesRef.current || [], []);
  const chatSearch = useChatSearch({
    serverChatId: searchServerChatId,
    localChatId: activeChatId,
    myUserId: currentUserId,
    getLoadedMessages: getLoadedMessagesForSearch,
  });
  // Results list over the chat while typing/filtering; closed after a pick so
  // the chat shows the message, ▲▼ then step through the results.
  const [searchListOpen, setSearchListOpen] = useState(false);
  const [searchPos, setSearchPos] = useState(-1);
  const [searchBarBottom, setSearchBarBottom] = useState(0);
  // Short info line: Android toast; iOS has none, so an inline pill (a
  // blocking Alert for "no messages after this date" would be heavy-handed).
  const [inlineToast, setInlineToast] = useState(null);
  const inlineToastTimer = useRef(null);
  useEffect(() => () => { if (inlineToastTimer.current) clearTimeout(inlineToastTimer.current); }, []);
  const notifyShort = useCallback((msg) => {
    if (Platform.OS === 'android') { ToastAndroid.show(msg, ToastAndroid.SHORT); return; }
    if (inlineToastTimer.current) clearTimeout(inlineToastTimer.current);
    setInlineToast(msg);
    try { AccessibilityInfo.announceForAccessibility(msg); } catch {}
    inlineToastTimer.current = setTimeout(() => { setInlineToast(null); inlineToastTimer.current = null; }, 2600);
  }, []);
  const onSearchQueryChange = useCallback((q) => {
    chatSearch.onChangeQuery(q);
    setSearchListOpen(true);
    setSearchPos(-1);
  }, [chatSearch.onChangeQuery]);
  const onSearchTypeChange = useCallback((t) => {
    chatSearch.onChangeType(t);
    setSearchListOpen(true);
    setSearchPos(-1);
  }, [chatSearch.onChangeType]);
  const searchJumpSeqRef = useRef(0);
  // A far result can mean loading hundreds of older messages first: show the
  // "Finding messages…" pill meanwhile.
  const [searchJumpBusy, setSearchJumpBusy] = useState(false);
  const goToSearchRow = useCallback(async (row) => {
    if (!row?.messageId || !jumpToMessage) return;
    const mine = ++searchJumpSeqRef.current;
    setSearchJumpBusy(true);
    let found = false;
    try {
      found = await jumpToMessage({ messageId: row.messageId, seq: row.seq });
    } finally {
      if (mine === searchJumpSeqRef.current) setSearchJumpBusy(false);
    }
    if (mine !== searchJumpSeqRef.current) return; // a newer pick won
    if (found) startPendingFocus(row.messageId);
    else showFocusNotFound();
  }, [jumpToMessage, startPendingFocus, showFocusNotFound]);
  const pickSearchRow = useCallback((row) => {
    const idx = chatSearch.rows.findIndex((r) => r.id === row.id);
    Keyboard.dismiss();
    setSearchListOpen(false);
    setSearchPos(idx);
    goToSearchRow(row);
  }, [chatSearch.rows, goToSearchRow]);
  // Rows are newest-first: ▲ (older) = next index, ▼ (newer) = previous index.
  const stepSearch = useCallback(async (dir) => {
    const rows = chatSearch.rows;
    if (!rows.length) return;
    let next = searchPos + (dir === 'older' ? 1 : -1);
    if (next >= rows.length && dir === 'older') {
      if (!chatSearch.hasMore) return;
      await chatSearch.loadMore();
      return; // rows update next render; the user taps ▲ again
    }
    if (next < 0) return;
    next = Math.min(next, rows.length - 1);
    setSearchPos(next);
    goToSearchRow(rows[next]);
  }, [chatSearch.rows, chatSearch.hasMore, chatSearch.loadMore, searchPos, goToSearchRow]);
  const searchSenderLabel = useCallback((row) => {
    if (row.isMine) return 'You';
    const handle = row.senderUserName ? `@${row.senderUserName}` : '';
    const name = row.senderId ? getReactionUserName(row.senderId) : '';
    if (name && name !== row.senderId) return name;
    if (row.senderHidesContact && handle) return handle;
    return row.senderName || handle || (isGroupChat ? 'Member' : 'Contact');
  }, [getReactionUserName, isGroupChat]);
  const resetChatSearch = useCallback(() => {
    chatSearch.reset();
    setSearchListOpen(false);
    setSearchPos(-1);
  }, [chatSearch.reset]);
  // Android back: results list → chat view → close search.
  useEffect(() => {
    if (!showSearchBar) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (searchListOpen && searchPos >= 0) { setSearchListOpen(false); return true; }
      resetChatSearch();
      setShowSearchBar(false);
      return true;
    });
    return () => sub.remove();
  }, [showSearchBar, searchListOpen, searchPos, resetChatSearch]);

  const [goToDateOpen, setGoToDateOpen] = useState(false);
  const [goToDateBusy, setGoToDateBusy] = useState(false);
  // Load + jump to the first message at/after `startMs` (server message:at-date).
  // `endMs` (optional): a hit after it counts as "nothing in range".
  // → { status: 'ok'|'none'|'out-of-range'|'offline'|'failed', messageId? }
  const jumpToFirstMessageFrom = useCallback(async (startMs, endMs = null) => {
    if (!searchServerChatId) return { status: 'failed' };
    let clearedAt = 0;
    try { clearedAt = Number(await ChatDatabase.getClearedAt(activeChatId)) || 0; } catch {}
    let at = startMs;
    if (clearedAt && at <= clearedAt) at = clearedAt + 1;
    // The first message on/after the day can be one deleted for me: step past
    // it a few times before giving up.
    for (let tries = 0; tries < 4; tries += 1) {
      const res = await messageAtDate({ chatId: searchServerChatId, date: at });
      if (!res.ok) return { status: res.offline ? 'offline' : 'failed' };
      if (!res.message?.messageId) return { status: tries === 0 ? 'none' : 'failed' };
      const msgAt = Date.parse(res.message.createdAt);
      // Nothing on/after the day: the server answers with the chat's LAST
      // message (older than the day).
      if (!Number.isNaN(msgAt) && msgAt < at) return { status: 'none', lastId: res.message.messageId, lastSeq: res.message.seq };
      if (endMs && !Number.isNaN(msgAt) && msgAt > endMs) return { status: 'out-of-range' };
      const found = await jumpToMessage({ messageId: res.message.messageId, seq: res.message.seq });
      if (found) { startPendingFocus(res.message.messageId); return { status: 'ok', messageId: res.message.messageId }; }
      if (Number.isNaN(msgAt)) break;
      at = msgAt + 1;
    }
    return { status: 'failed' };
  }, [searchServerChatId, activeChatId, jumpToMessage, startPendingFocus]);

  const goToDate = useCallback(async (day) => {
    setGoToDateOpen(false);
    if (!day || goToDateBusy) return;
    setGoToDateBusy(true);
    try {
      const r = await jumpToFirstMessageFrom(new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime());
      if (r.status === 'ok') return;
      if (r.status === 'offline') { notifyShort("You're offline. Connect to the internet to go to a date."); return; }
      if (r.status === 'none') {
        notifyShort('There are no messages after this date');
        // Show the latest message instead.
        if (r.lastId) {
          const found = await jumpToMessage({ messageId: r.lastId, seq: r.lastSeq });
          if (found) startPendingFocus(r.lastId);
        }
        return;
      }
      notifyShort("Couldn't open that date");
    } finally {
      setGoToDateBusy(false);
    }
  }, [goToDateBusy, jumpToFirstMessageFrom, jumpToMessage, startPendingFocus, notifyShort]);

  // Date chip with no text / type: the chat itself scrolls to the first
  // message of the range (results list stays one tap away — the counter /
  // the search field). With text or a type, the results list shows as usual.
  const dateJumpSeqRef = useRef(0);
  // iOS gives focus back to the search field when the date menu / calendar
  // closes; that focus must not reopen the list (or the keyboard) over the
  // chat we just scrolled.
  const ignoreSearchFocusUntilRef = useRef(0);
  const [dateJumpTargetId, setDateJumpTargetId] = useState(null);
  const onSearchDateChange = useCallback(async (f) => {
    chatSearch.onChangeDate(f);
    setSearchPos(-1);
    setDateJumpTargetId(null);
    const mine = ++dateJumpSeqRef.current;
    const range = resolveDateFilter(f);
    const plainDateOnly = !String(chatSearch.query || '').trim() && !chatSearch.type;
    if (!range?.from || !plainDateOnly) { setSearchListOpen(true); return; }
    ignoreSearchFocusUntilRef.current = Date.now() + 1500;
    Keyboard.dismiss();
    setSearchListOpen(false);
    setGoToDateBusy(true);
    let r;
    try {
      r = await jumpToFirstMessageFrom(range.from.getTime(), range.to ? range.to.getTime() : null);
    } finally {
      if (mine === dateJumpSeqRef.current) setGoToDateBusy(false);
    }
    if (mine !== dateJumpSeqRef.current) return;
    if (r.status === 'ok') setDateJumpTargetId(r.messageId);
    else setSearchListOpen(true); // "No messages found" / offline results
  }, [chatSearch.onChangeDate, chatSearch.query, chatSearch.type, jumpToFirstMessageFrom]);
  // Once the range's results arrive, point the ▲▼ counter at the jumped row.
  // The jumped row is the range's OLDEST, so it can sit a few pages in: page
  // on (bounded) until it shows up.
  const dateJumpPagesRef = useRef(0);
  useEffect(() => {
    if (!dateJumpTargetId) { dateJumpPagesRef.current = 0; return; }
    if (chatSearch.loading || chatSearch.loadingMore) return;
    const i = chatSearch.rows.findIndex((row) => sameId(row.messageId, dateJumpTargetId));
    if (i >= 0) { setSearchPos(i); setDateJumpTargetId(null); return; }
    if (chatSearch.hasMore && dateJumpPagesRef.current < 6) {
      dateJumpPagesRef.current += 1;
      chatSearch.loadMore();
      return;
    }
    if (chatSearch.rows.length) setSearchPos(chatSearch.rows.length - 1);
    setDateJumpTargetId(null);
  }, [dateJumpTargetId, chatSearch.rows, chatSearch.loading, chatSearch.loadingMore, chatSearch.hasMore, chatSearch.loadMore]);

  const navigateToReplyParentRef = useRef(null);
  const navigateToReplyParent = useCallback(async (originalMsgId, depth = 0) => {
    if (!originalMsgId) return;
    const idStr = String(originalMsgId);

    const findIdx = (list) => list.findIndex(m =>
      sameId(m.serverMessageId, idStr) ||
      sameId(m.id, idStr) ||
      sameId(m.tempId, idStr) ||
      sameId(m.clientMessageId, idStr) ||
      sameId(m.messageId, idStr)
    );

    let idx = findIdx(messages);

    // Not in current window? Try paging older messages in — once per depth.
    // Depth cap prevents an infinite loop if the parent doesn't exist locally.
    // CRITICAL: recurse through the REF, not the closure — this instance's
    // `messages`/`hasMoreMessages` are frozen from the tap-time render, so
    // calling ourselves directly would re-search the OLD list forever and
    // navigation silently died for any message outside the loaded window.
    if (idx === -1 && hasMoreMessages && depth < 8) {
      try {
        await loadMoreMessages();
      } catch {}
      requestAnimationFrame(() => navigateToReplyParentRef.current?.(originalMsgId, depth + 1));
      return;
    }

    if (idx === -1 && jumpToMessage) {
      // Still not loaded after paging — the parent is older than the pages we
      // walked. Load the window around it (SQLite, then server backfill); the
      // pending-focus effect scrolls + highlights once it renders.
      const found = await jumpToMessage({ messageId: idStr });
      if (found) {
        startPendingFocus(idStr);
        return;
      }
    }

    if (idx === -1) {
      // Last-ditch fallback — flash the highlight on whichever id matches
      // when this row eventually renders. Gives the user a visual cue.
      if (replyHighlightTimer.current) clearTimeout(replyHighlightTimer.current);
      setReplyHighlightId(idStr);
      replyHighlightTimer.current = setTimeout(() => {
        setReplyHighlightId(null);
        replyHighlightTimer.current = null;
      }, 3000);
      return;
    }

    // Same walk as open-at-message: reaches rows that aren't rendered yet.
    scrollToRowReliably(messages[idx]?.serverMessageId || messages[idx]?.id || idStr);

    const targetMsg = messages[idx];
    const targetKey =
      targetMsg?.serverMessageId ||
      targetMsg?.id ||
      targetMsg?.tempId ||
      targetMsg?.clientMessageId ||
      targetMsg?.messageId;
    if (targetKey) {
      if (replyHighlightTimer.current) clearTimeout(replyHighlightTimer.current);
      setReplyHighlightId(targetKey);
      replyHighlightTimer.current = setTimeout(() => {
        setReplyHighlightId(null);
        replyHighlightTimer.current = null;
      }, 3000);
    }
  }, [messages, hasMoreMessages, loadMoreMessages, jumpToMessage, startPendingFocus, scrollToRowReliably]);
  // Fresh-closure handle for the pagination recursion above.
  navigateToReplyParentRef.current = navigateToReplyParent;

  const recordingDurationLabel = useMemo(() => {
    const totalSec = Math.max(0, Math.floor(recordingDurationMs / 1000));
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }, [recordingDurationMs]);

  // Location share can take several seconds for a GPS fix — surface progress.
  const [fetchingLocation, setFetchingLocation] = useState(false);

  // AttachmentSheet owns its own open/close animation and stays mounted through
  // the slide-out, so closing is just a state flip here. The callback still
  // runs after the flip so an option's action (picker, camera, GPS) fires with
  // the sheet already on its way out.
  const closeMediaPanelAnimated = useCallback((afterClose) => {
    closeMediaOptions();
    if (typeof afterClose === 'function') afterClose();
  }, [closeMediaOptions]);

  const handleToggleMediaOptions = useCallback(() => {
    if (showMediaOptions) {
      closeMediaPanelAnimated();
      return;
    }
    // An open keyboard collapsing AFTER the sheet mounts made the whole
    // screen jump mid-animation — settle the layout first, then slide up.
    Keyboard.dismiss();
    openMediaOptions();
  }, [showMediaOptions, closeMediaPanelAnimated, openMediaOptions]);


  const handleCameraCapture = useCallback(async () => {
    // Camera backgrounds the app; suspend the app lock so returning isn't a re-lock.
    suspendAppLock();
    try {
      // Re-asks the OS even when camera was denied on the startup screen; once the
      // OS refuses to ask again the helper offers Settings instead.
      const cameraOk = await ensurePermission(PERMISSION_IDS.CAMERA, {
        purpose: 'Allow camera access to capture a photo for this chat.',
      });
      if (!cameraOk) return;

      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: 1,
        allowsEditing: false,
      });

      if (result.canceled) return;
      const asset = result.assets?.[0];
      if (!asset?.uri) return;

      // Stage into the composer strip (thumbnail + ✕ + the View Once "1"
      // toggle) so the capture can be sent as view-once too — send fires on
      // the user's send tap.
      setPendingMedia({
        file: {
          uri: asset.uri,
          name: asset.fileName || `camera_${Date.now()}.jpg`,
          type: asset.mimeType || 'image/jpeg',
          size: asset.fileSize || 0,
          width: Number(asset.width) || undefined,
          height: Number(asset.height) || undefined,
        },
        type: 'image',
      });
    } catch (error) {
      console.error('camera capture error', error);
      Alert.alert('Error', 'Unable to open camera right now.');
    } finally {
      resumeAppLock();
    }
  }, [setPendingMedia]);

  const handleAudioPick = useCallback(async () => {
    // Document picker backgrounds the app; suspend the app lock for the round trip.
    suspendAppLock();
    try {
      // Files/storage only exists as a runtime permission on Android 8–12; on
      // newer Android and iOS this resolves true without a dialog.
      const filesOk = await ensurePermission(PERMISSION_IDS.FILES, {
        purpose: 'Allow file access to attach an audio file.',
      });
      if (!filesOk) return;

      const result = await DocumentPicker.getDocumentAsync({
        type: ['audio/*'],
        copyToCacheDirectory: false,
      });
      if (result.canceled) return;
      const asset = result.assets?.[0];
      if (!asset?.uri) return;

      // No preview stage — picked audio uploads immediately (user rule).
      sendMedia({
        file: {
          uri: asset.uri,
          name: asset.name || `audio_${Date.now()}`,
          type: asset.mimeType || 'audio/mpeg',
          size: asset.size || 0,
        },
        type: 'audio',
      }).catch(() => {});
    } catch (error) {
      console.error('audio picker error', error);
      Alert.alert('Error', 'Unable to pick audio file.');
    } finally {
      resumeAppLock();
    }
  }, [sendMedia]);

  // Step 36: the Location tile opens the "Send location" screen (map, search,
  // current location). The pick comes back through locationPickBridge with the
  // requestId this chat made, and is sent here with sendLocationMessage.
  const locationPickUnsubRef = useRef(null);
  useEffect(() => () => { locationPickUnsubRef.current?.(); }, []);
  const handleShareLocation = useCallback(async () => {
    if (!isConnected) {
      Alert.alert('Offline', 'Connect to the internet to share a location.');
      return;
    }
    locationPickUnsubRef.current?.();
    const requestId = newLocationRequestId();
    locationPickUnsubRef.current = onLocationPicked(requestId, async (pick) => {
      locationPickUnsubRef.current?.();
      locationPickUnsubRef.current = null;
      try {
        await sendLocationMessage({
          latitude: pick.latitude,
          longitude: pick.longitude,
          address: pick.address || '',
          name: pick.name || '',
          kind: ['place', 'live'].includes(pick.kind) ? pick.kind : 'current',
          durationSec: pick.durationSec,
          mapPreviewUrl: `https://maps.google.com/?q=${pick.latitude},${pick.longitude}`,
        });
      } catch (error) {
        console.error('share location error', error?.message);
        Alert.alert('Error', 'Unable to send this location.');
      }
    });
    navigation.navigate('LocationPicker', { requestId });
  }, [isConnected, sendLocationMessage, navigation]);

  const handleShareDeviceContact = useCallback(async () => {
    // The contact picker backgrounds the app; suspend the app lock for the round trip.
    suspendAppLock();
    try {
      if (!isConnected) {
        Alert.alert('Offline', 'Connect to internet to share contact.');
        return;
      }

      const permission = await Contacts.requestPermissionsAsync();
      if (permission.status !== 'granted') {
        Alert.alert('Permission required', 'Contacts permission is required to share a contact.');
        return;
      }

      // Contacts must be synced (fetched) at least once before sharing —
      // otherwise the registered-user lookup below has nothing to match against.
      let syncedCount = 0;
      try {
        syncedCount = await ContactDatabase.getContactCount();
      } catch (_err) {
        syncedCount = 0;
      }
      if (!syncedCount) {
        Alert.alert(
          'Contacts not fetched',
          'Please fetch your contacts first, then share a contact. Open the New Chat screen to sync your contacts.'
        );
        return;
      }

      const selected = await Contacts.presentContactPickerAsync();
      if (!selected?.id) return;

      const full = await Contacts.getContactByIdAsync(selected.id, [
        Contacts.Fields.PhoneNumbers,
        Contacts.Fields.Image,
      ]);

      const contactName = full?.name || full?.firstName || 'Unknown contact';
      const phoneNumbers = (full?.phoneNumbers || []).map(p => ({
        label: p.label || 'mobile',
        number: p.number || '',
      })).filter(p => p.number);
      const primaryPhone = phoneNumbers[0]?.number || '';

      if (!primaryPhone) {
        Alert.alert('No phone number', 'Selected contact has no phone number.');
        return;
      }

      // Split the dial code off with libphonenumber-js — the same parser
      // ContactHasher.toE164 and contact sync already use, so a shared contact
      // and a synced one describe the same number identically.
      //
      // The old rule was `match(/^(\+\d{1,3})(.+)$/)`, and `\d{1,3}` is greedy:
      // it ALWAYS took three digits. Every Indian number came out split as
      // "+917" / "878121033" — a dial code that doesn't exist and a national
      // number missing its leading digit, on the card and in the payload.
      const phoneClean = primaryPhone.replace(/[\s\-()]/g, '');
      let countryCode = '';
      let mobileNumber = phoneClean;
      const parsedPhone = (() => {
        try { return parsePhoneNumberFromString(phoneClean, 'IN'); } catch { return null; }
      })();
      if (parsedPhone?.countryCallingCode && parsedPhone?.nationalNumber) {
        countryCode = `+${parsedPhone.countryCallingCode}`;
        mobileNumber = String(parsedPhone.nationalNumber);
      }
      // Unparseable: leave the number whole rather than guess a split. The card
      // renders `countryCode ? \`${countryCode} ${mobileNumber}\` : mobileNumber`,
      // so an empty code shows the full number as typed — wrong-looking is
      // better than wrong.

      // Check if this contact is registered in the app — match against the
      // synced contact directory in SQLite (source of truth for contact sync).
      let isRegistered = false;
      let registeredUserId = null;
      let registeredProfileImage = '';
      try {
        const registeredRows = await ContactDatabase.loadRegisteredContacts();
        const pickedDigits = phoneClean.replace(/\D/g, '');
        const found = (registeredRows || []).find((c) => {
          if (!c) return false;
          const cDigits = String(c.normalizedPhone || c.phone || c.mobileFormatted || '').replace(/\D/g, '');
          // endsWith both ways survives country-code / local-format differences.
          return cDigits && pickedDigits && (pickedDigits.endsWith(cDigits) || cDigits.endsWith(pickedDigits));
        });
        if (found && (found.userId || found.type === 'registered')) {
          isRegistered = true;
          registeredUserId = found.userId || null;
          registeredProfileImage = found.profileImage || found.profilePicture || '';
        }
      } catch (e) {
        // Ignore lookup errors
      }

      await sendContactMessage({
        fullName: contactName,
        countryCode,
        mobileNumber,
        userId: registeredUserId,
        profileImage: registeredProfileImage,
        isRegistered,
      });
    } catch (error) {
      console.error('share contact error', error);
      Alert.alert('Error', 'Unable to share contact right now.');
    } finally {
      resumeAppLock();
    }
  }, [isConnected, sendContactMessage]);

  /**
   * Media sent from AttachmentSheet's gallery grid + caption bar.
   *
   * The sheet's caption bar IS the send (WhatsApp picker), so nothing is staged
   * into the composer — it goes out over the same calls the composer's send
   * makes:
   *   • one photo/video → sendMedia, with the caption.
   *   • several        → one album through sendMediaGroup, with the caption.
   * Nothing about the upload, the optimistic row, or the socket emit changes —
   * only where the file objects came from.
   */
  const handleSheetSendMedia = useCallback((files, options = {}) => {
    if (!files?.length) return;
    // The composer's send refuses while I have this peer blocked. A single pick
    // used to inherit that by being staged there; sending directly must repeat it.
    if (!isGroupChat && iBlockedPeer) {
      Alert.alert('You blocked this contact', 'Unblock them to send a message.', [
        { text: 'Cancel', style: 'cancel' },
        // Called lazily: it is declared further down this component, so it
        // cannot sit in the deps array (TDZ during render).
        { text: 'Unblock', onPress: () => handleUnblockFromChat() },
      ]);
      return;
    }
    const typeOf = (file) => (String(file.type || '').startsWith('video') ? 'video' : 'image');
    const caption = String(options.caption || '').trim();

    // View once goes out as ONE MESSAGE PER FILE, deliberately.
    //
    // The server contract carries `viewOnce` on a single media row that
    // persists with no media URLs (see sendMedia's isViewOnceSend branch);
    // album rows carry mediaItems[] and have no view-once form at all. Sending
    // them individually reuses that proven path instead of inventing a payload
    // the backend does not implement — and it matches WhatsApp, where a
    // view-once media is always its own bubble.
    //
    // Chained rather than fired in parallel so the bubbles land in the order
    // the user picked them, and so N uploads do not start at once.
    if (options.viewOnce) {
      files.reduce(
        (chain, file) => chain.then(() => (
          sendMedia({ file, type: typeOf(file), viewOnce: true })
            .catch((err) => console.warn('[sendMedia] view-once sheet-send error:', err?.message))
        )),
        Promise.resolve(),
      );
      return;
    }

    if (files.length === 1) {
      const file = files[0];
      sendMedia({ file, type: typeOf(file) }, { caption })
        .catch((err) => console.warn('[sendMedia] sheet-send error:', err?.message));
      return;
    }
    sendMediaGroup({ files, caption })
      .catch((err) => console.warn('[sendMediaGroup] sheet-send error:', err?.message));
  }, [isGroupChat, iBlockedPeer, sendMedia, sendMediaGroup]);

  // The sheet's folder FAB — hands off to the OS picker for anything the
  // Recents grid does not surface (other apps' albums, cloud providers).
  const handleSheetOpenSystemPicker = useCallback(() => {
    handlePickMedia('image').catch((err) => console.warn('[handlePickMedia] sheet folder error:', err?.message));
  }, [handlePickMedia]);

  const handleMediaOptionSelect = useCallback((option) => {
    // AttachmentSheet hands over the whole option object; every other call site
    // still passes the bare key.
    const key = typeof option === 'string' ? option : option?.id;
    const run = async () => {
      if (key === 'gallery') {
        await handlePickMedia('image');
        return;
      }
      if (key === 'video') {
        await handlePickMedia('video');
        return;
      }
      if (key === 'document') {
        await handlePickMedia('document');
        return;
      }
      if (key === 'camera') {
        await handleCameraCapture();
        return;
      }
      if (key === 'audio') {
        await handleAudioPick();
        return;
      }
      if (key === 'contact') {
        await handleShareDeviceContact();
        return;
      }
      if (key === 'location') {
        await handleShareLocation();
        return;
      }
      // Every tile in ATTACH_OPTIONS is handled above, so this is unreachable
      // today — it only fires if a new tile is added without a branch here.
      console.warn('[ChatScreen] unhandled attachment option:', key);
    };

    closeMediaPanelAnimated(() => {
      // The action fires while the sheet is still sliding out. Android can
      // reject a picker launched against a detaching view — ImageProvider's
      // launchImageLibrarySafe already waits out the interaction and retries
      // that exact error, so nothing is delayed here.
      run().catch((error) => {
        console.error('media option action error', error);
      });
    });
  }, [
    closeMediaPanelAnimated,
    handlePickMedia,
    handleCameraCapture,
    handleAudioPick,
    handleShareDeviceContact,
    handleShareLocation,
  ]);


  // Hardware back with the emoji panel open closes ONLY the panel — the screen
  // navigates back only when nothing is open (keyboard-parity: back dismisses
  // the "keyboard replacement" first). Registered AFTER the selection-toolbar
  // handler, so this runs FIRST (LIFO) — the panel closes before selection is
  // considered.
  // The attachment sheet is NOT handled here any more — it registers its own
  // handler while it is up (and therefore runs first, LIFO), because back has
  // to collapse full → half before it is allowed to close.
  useEffect(() => {
    if (!showEmojiPanel) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (showEmojiPanel) {
        setShowEmojiPanel(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [showEmojiPanel]);


  // The live keyboard movement is driven by react-native-keyboard-controller via
  // `rootKeyboardStyle`. These listeners only (a) capture the resting keyboard
  // height so the emoji panel can match it, and (b) keep focus/emoji UI state.
  useEffect(() => {
    const isIOS = Platform.OS === 'ios';
    const showEvent = isIOS ? 'keyboardDidShow' : 'keyboardDidShow';
    const hideEvent = isIOS ? 'keyboardWillHide' : 'keyboardDidHide';

    const showSub = Keyboard.addListener(showEvent, (event) => {
      const nextHeight = event?.endCoordinates?.height || 0;
      if (nextHeight > 0) setKeyboardHeight(nextHeight);
      setIsInputFocused(true);
      setShowEmojiPanel(false);
    });

    const hideSub = Keyboard.addListener(hideEvent, () => {
      setIsInputFocused(false);
    });

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  useEffect(() => {
    return () => {
      clearRecordingInterval();
      if (audioRecordingRef.current) {
        audioRecordingRef.current.stopAndUnloadAsync().catch(() => {});
      }
    };
  }, [clearRecordingInterval]);

  // emojiPanelAnim no longer needed — emoji panel is inline below input bar


  useEffect(() => () => {
    clearStickyDateHideTimer();
  }, [clearStickyDateHideTimer]);

  // Animate scroll-to-bottom button
  useEffect(() => {
    // Reduced motion: snap (no spring) when the OS asks for less animation.
    if (reduceMotion) {
      scrollBtnAnim.setValue(showScrollButton ? 1 : 0);
      return;
    }
    Animated.spring(scrollBtnAnim, {
      toValue: showScrollButton ? 1 : 0,
      damping: 18,
      stiffness: 280,
      mass: 0.6,
      useNativeDriver: true,
    }).start();
  }, [showScrollButton, scrollBtnAnim, reduceMotion]);

  // New messages counter
  useEffect(() => {
    const latestId = messages?.[0]?.id || messages?.[0]?.serverMessageId || null;
    if (!latestId) return;
    if (!previousTopMessageRef.current) {
      previousTopMessageRef.current = latestId;
      return;
    }
    if (previousTopMessageRef.current !== latestId && !isAtLatest) {
      setNewMessagesCount(prev => prev + 1);
    }
    previousTopMessageRef.current = latestId;
  }, [messages, isAtLatest]);

  // WhatsApp-style auto-scroll to the newest message. This is an INVERTED list,
  // so the bottom edge (newest) is offset 0. When a brand-new latest message
  // appears we pin the view to the bottom if EITHER:
  //   (a) it's my own outgoing message — I just sent it, so it must never be
  //       left hidden below the fold (the exact bug in the screenshots), or
  //   (b) I'm already following the latest message.
  // If I'm scrolled up reading history and someone ELSE writes, we leave the
  // scroll position alone — the "new messages" pill handles that case.
  useEffect(() => {
    const latest = messages?.[0];
    const latestId = latest?.id || latest?.serverMessageId || null;
    if (!latestId) return;
    // First run: an inverted list already opens pinned to the newest message,
    // so just record the id without an initial animated jump.
    if (lastAutoScrollIdRef.current === null) {
      lastAutoScrollIdRef.current = latestId;
      return;
    }
    if (lastAutoScrollIdRef.current === latestId) return;
    lastAutoScrollIdRef.current = latestId;

    const isMine = isOutgoingMessage(latest, currentUserId);
    if (!isMine && !isAtLatest) return;
    if (isMine && focusAnchorRef.current) {
      focusAnchorRef.current = null;
      setFocusAnchorId(null);
    }


    const pinToBottom = () => flatListRef?.current?.scrollToOffset?.({ offset: 0, animated: true });
    // Next frame so the freshly-inserted row is laid out first, then once more
    // shortly after to defeat maintainVisibleContentPosition nudging the new
    // row off-screen when it inserts at index 0.
    requestAnimationFrame(pinToBottom);
    setTimeout(pinToBottom, 120);
  }, [messages, isAtLatest, currentUserId, flatListRef]);

  // OPEN-AT-NEWEST GUARANTEE. An inverted list opens at offset 0 (newest), but
  // the initial hydration happens in waves — cached page paint, then the SQLite
  // refresh, then history/delta sync inserting rows — and
  // maintainVisibleContentPosition anchors to a row from an EARLIER wave, which
  // can leave the view parked above the latest messages so the user has to
  // scroll down on open. For a short window after the chat opens, keep pinning
  // the list back to offset 0 (non-animated — this is initial positioning, not
  // a scroll) every time the newest message changes. Once the window closes,
  // the normal auto-scroll rules above own the position.
  const openPinUntilRef = useRef(0);
  const openPinChatId = String(chatData?.chatId || chatData?._id || route?.params?.chatId || '');
  useEffect(() => {
    openPinUntilRef.current = Date.now() + 2500;
  }, [openPinChatId]);
  useEffect(() => {
    if (!messages?.length) return;
    if (Date.now() > openPinUntilRef.current) return;
    const pin = () => {
      if (Date.now() > openPinUntilRef.current + 400) return;
      flatListRef?.current?.scrollToOffset?.({ offset: 0, animated: false });
    };
    requestAnimationFrame(pin);
    const t = setTimeout(pin, 250);
    return () => clearTimeout(t);
  }, [messages, flatListRef]);

  useEffect(() => {
    if (!messages?.length) {
      setStickyDateLabel('');
      topVisibleIndexRef.current = -1;
      return;
    }
    setStickyDateLabel((prev) => prev || getFloatingDateLabel(getMessageDateKey(messages[0])));
  }, [messages, getFloatingDateLabel, getMessageDateKey]);

  // Menu handlers
  const handleToggleSearchBar = () => {
    setShowMenu(false);
    setShowSearchBar(prev => {
      const next = !prev;
      if (!next) {
        clearSearch();
        resetChatSearch();
      }
      return next;
    });
  };

  const handleCloseSearchBar = () => {
    clearSearch();
    resetChatSearch();
    setShowSearchBar(false);
  };

  const handleOpenContactInfo = () => {
    setShowMenu(false);
    const isGroupChat = Boolean(chatData?.chatType === 'group' || chatData?.isGroup);
    const isBroadcast = Boolean(chatData?.chatType === 'broadcast' || chatData?.isBroadcast);
    if (isBroadcast) {
      navigation.navigate('ChannelInfo', {
        channelId: chatData?.broadcastChannelId || chatData?.chatId || chatData?._id || route?.params?.chatId,
        item: chatData,
      });
    } else if (isGroupChat) {
      navigation.navigate('GroupInfo', {
        groupId: chatData?.groupId || chatData?.group?._id || chatData?.chatId || chatData?._id || route?.params?.chatId,
        item: chatData,
      });
    } else {
      navigation.navigate('UserB', { item: chatData });
    }
  };

  const handleChatMuteOptions = () => {
    setShowMenu(false);
    const now = Date.now();
    const currentlyMuted = Boolean(isChatMuted) && (!muteUntil || muteUntil > now);
    const options = [
      { text: 'Cancel', style: 'cancel' },
      { text: '1 hour', onPress: () => toggleChatMute(60 * 60 * 1000) },
      { text: '8 hours', onPress: () => toggleChatMute(8 * 60 * 60 * 1000) },
      { text: '1 week', onPress: () => toggleChatMute(7 * 24 * 60 * 60 * 1000) },
      { text: 'Always', onPress: () => toggleChatMute(365 * 24 * 60 * 60 * 1000) },
    ];

    if (currentlyMuted) {
      options.splice(1, 0, { text: 'Unmute', onPress: () => toggleChatMute(null) });
    }

    Alert.alert('Mute notifications', 'Choose mute duration', options);
  };


  // Animated open/close for the WhatsApp-style dropdown popover
  const openChatMenu = useCallback(() => {
    setShowMenu(true);
    menuScaleAnim.setValue(0.85);
    menuOpacityAnim.setValue(0);
    Animated.parallel([
      Animated.spring(menuScaleAnim, { toValue: 1, tension: 110, friction: 9, useNativeDriver: true }),
      Animated.timing(menuOpacityAnim, { toValue: 1, duration: 140, useNativeDriver: true }),
    ]).start();
  }, [menuScaleAnim, menuOpacityAnim]);

  const closeChatMenu = useCallback(() => {
    Animated.parallel([
      Animated.timing(menuScaleAnim, { toValue: 0.9, duration: 110, useNativeDriver: true }),
      Animated.timing(menuOpacityAnim, { toValue: 0, duration: 110, useNativeDriver: true }),
    ]).start(() => setShowMenu(false));
  }, [menuScaleAnim, menuOpacityAnim]);

  // Open the confirmation modal — "Clear chat" only soft-deletes for the
  // requesting user (User A). The peer's chat history stays intact.
  const handleClearChatOptions = useCallback(() => {
    closeChatMenu();
    // small delay so the sheet exits before the modal enters
    setTimeout(() => setClearChatModalVisible(true), 200);
  }, [closeChatMenu]);

  const onConfirmClearChat = useCallback(async () => {
    if (isClearingChat) return;
    setIsClearingChat(true);
    try {
      await clearChatForMe();
      setClearChatModalVisible(false);
    } catch (error) {
      Alert.alert('Clear Chat', error?.message || 'Unable to clear chat right now. Please try again.');
    } finally {
      setIsClearingChat(false);
    }
  }, [clearChatForMe, isClearingChat]);

  // Delete for everyone — soft-deletes the chat on the server for both
  // participants (each message gets BOTH users added to `deletedFor`,
  // each user's ChatSummary is removed). Both User A and User B see the
  // chat disappear from their list.
  const handleDeleteForEveryone = useCallback(() => {
    closeChatMenu();
    setTimeout(() => setDeleteEveryoneModalVisible(true), 200);
  }, [closeChatMenu]);

  const onConfirmDeleteForEveryone = useCallback(async () => {
    if (isDeletingEveryone) return;
    setIsDeletingEveryone(true);
    try {
      await clearChatForEveryone();
      setDeleteEveryoneModalVisible(false);
      // Chat row stays in both users' lists — only the messages are cleared.
      // The user remains in the chat, which now shows the empty state.
    } catch (error) {
      Alert.alert(
        'Clear for everyone',
        error?.message || 'Unable to clear this chat for everyone right now. Please try again.'
      );
    } finally {
      setIsDeletingEveryone(false);
    }
  }, [clearChatForEveryone, isDeletingEveryone]);

  const renderChatEmptyState = useCallback(() => (
    // Rendered as a normal (non-inverted) overlay OUTSIDE the inverted FlatList,
    // so NO inversion transform is applied — text stays upright on both iOS and
    // Android (incl. the new architecture, where a manual scaleY:-1 inside an
    // inverted list was rendering mirrored).
    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 24 }}>
      {/* Same chip as every other date separator — it used to carry its own
          slightly-different literals, so the empty state's "TODAY" did not
          match the one a real conversation shows. */}
      <View style={{
        backgroundColor: dateChipColors(theme).bg,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: dateChipColors(theme).border,
        paddingHorizontal: 14,
        paddingVertical: 5,
        borderRadius: 8,
        marginBottom: 10,
      }}>
        <Text maxFontSizeMultiplier={1.2} style={{
          fontSize: 12,
          color: dateChipColors(theme).text,
          fontFamily: 'Roboto-Medium',
          letterSpacing: 0.1,
        }}>
          TODAY
        </Text>
      </View>
      <View style={{
        backgroundColor: dateChipColors(theme).bg,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: dateChipColors(theme).border,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        alignItems: 'center',
        maxWidth: '85%',
      }}>
        <Text maxFontSizeMultiplier={1.2} style={{ color: theme.colors.systemText, fontSize: 12.5, lineHeight: 18, fontFamily: 'Roboto-Regular', textAlign: 'center' }}>
          Messages and calls are encrypted in transit between your phone and TalksTry.
        </Text>
      </View>
    </View>
  ), [theme]);

  useEffect(() => {
    // setLayoutAnimationEnabledExperimental is a no-op under the New Architecture
    // (Fabric). LayoutAnimation works natively now, so we don't need to opt in.
    if (Platform.OS === 'android'
        && UIManager?.setLayoutAnimationEnabledExperimental
        && !global?.nativeFabricUIManager) {
      UIManager.setLayoutAnimationEnabledExperimental(true);
    }
  }, []);

  // Render functions
  const renderDateBadge = useCallback((dateKey) => {
    const displayDate = getDateLabel(dateKey);
    const chip = dateChipColors(theme);
    return (
      <View style={{ alignItems: 'center', marginVertical: 8 }}>
        <View style={{
          backgroundColor: chip.bg,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: chip.border,
          paddingHorizontal: 12,
          paddingVertical: 5,
          borderRadius: 8,
          shadowColor: theme.colors.shadow,
          shadowOffset: { width: 0, height: 0.5 },
          shadowOpacity: 0.08,
          shadowRadius: 2,
          elevation: 1,
        }}>
          <Text maxFontSizeMultiplier={1.2} style={{
            fontSize: 12,
            color: chip.text,
            fontFamily: 'Roboto-Medium',
            letterSpacing: 0.1,
          }}>
            {displayDate}
          </Text>
        </View>
      </View>
    );
  }, [theme, getDateLabel]);

  // In inverted FlatList: index 0 = newest (bottom), last = oldest (top)
  // We render the badge AFTER the message item in JSX → appears ABOVE in inverted view
  // Show badge when this message's date differs from the next item (older) — meaning
  // this is the LAST message of its date group when scrolling up
  const shouldShowDateAbove = useCallback((msg, index, messagesArray) => {
    const dateKey = getMessageDateKey(msg);
    // Always show for the oldest message (top of chat)
    if (index === messagesArray.length - 1) return dateKey;
    const olderDateKey = getMessageDateKey(messagesArray[index + 1]);
    if (dateKey !== olderDateKey) return dateKey;
    return null;
  }, [getMessageDateKey]);

  const highlightSearchText = (textToHighlight) => {
    if (!isSearching || !search.trim()) return textToHighlight;
    const searchQuery = search.trim();
    const regex = new RegExp(`(${searchQuery})`, 'gi');
    const parts = (textToHighlight || "").split(regex);
    return parts.map((part, i) => 
      part.toLowerCase() === searchQuery.toLowerCase() 
        ? <Text key={i} style={{ backgroundColor: '#FFEB3B', color: '#000', fontFamily: 'Roboto-SemiBold' }}>{part}</Text>
        : part
    );
  };

  const decodeHtmlEntities = (value = '') => {
    return String(value)
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'");
  };

  const sanitizeRichMessage = useCallback((rawValue) => {
    let safe = String(rawValue ?? '');

    // Only treat the text as rich HTML when it actually IS markup from the web
    // client's editor (<p>/<br>/<strong>… structure). Shared CODE frequently
    // contains <View>, <script>, <div> etc. — stripping those (the old
    // unconditional behavior) deleted the whole snippet and the bubble rendered
    // BLANK. Plain text is safe as-is: RN <Text> never executes markup, so tags
    // in user code can render literally.
    const looksLikeRichHtml = /<\/?(p|br|div|span|strong|b|em|i|u|s|del|strike|code|pre|blockquote|a|ul|ol|li|h[1-6])\b[^>]*>/i.test(safe);
    if (!looksLikeRichHtml) {
      return safe
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\u00A0/g, ' ')
        .replace(/\n{4,}/g, '\n\n\n');
    }

    // Strip high-risk tags and inline event handlers.
    safe = safe
      .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
      .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
      .replace(/<object[\s\S]*?>[\s\S]*?<\/object>/gi, '')
      .replace(/<embed[\s\S]*?>[\s\S]*?<\/embed>/gi, '')
      .replace(/\s+on\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/javascript\s*:/gi, '');

    // Preserve only safe formatting semantics by converting allowed tags to lightweight inline markers.
    safe = safe
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
      .replace(/<p[^>]*>/gi, '')
      .replace(/<\/p>/gi, '\n')
      .replace(/<strong[^>]*>|<b[^>]*>/gi, '**')
      .replace(/<\/strong>|<\/b>/gi, '**')
      .replace(/<em[^>]*>|<i[^>]*>/gi, '*')
      .replace(/<\/em>|<\/i>/gi, '*')
      .replace(/<u[^>]*>/gi, '++')
      .replace(/<\/u>/gi, '++')
      .replace(/<code[^>]*>/gi, '`')
      .replace(/<\/code>/gi, '`')
      .replace(/<ul[^>]*>|<\/ul>|<ol[^>]*>|<\/ol>/gi, '')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<\/li>/gi, '\n')
      .replace(/<a\b[^>]*href\s*=\s*("|')([^"']+)("|')[^>]*>([\s\S]*?)<\/a>/gi, (_m, _q1, href, _q2, label) => {
        const cleanedLabel = String(label || '').replace(/<[^>]+>/g, '').trim() || href;
        return `[${cleanedLabel}](${href})`;
      })
      .replace(/<[^>]+>/g, '');

    safe = decodeHtmlEntities(safe)
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\u00A0/g, ' ')
      .replace(/\n{4,}/g, '\n\n\n');

    return safe;
  }, []);

  const parseInlineTokens = useCallback((line = '') => {
    // Groups 1-9: markdown link / code / bold / italic / underline / explicit http(s)|www URL.
    // Group 10: bare email → mailto. Group 11: bare domain (example.com/.in/.org …) → https,
    // WhatsApp-style. The bare-domain alt uses a curated TLD list + a `(?![a-z])` boundary so
    // it doesn't false-match words like "example.communication" or "node.js". `i` flag lets it
    // catch upper-case domains/TLDs too.
    const pattern = /\[([^\]]+)\]\((https?:\/\/[^\s)]+|www\.[^\s)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_|\+\+([^+]+)\+\+|(https?:\/\/[^\s]+|www\.[^\s]+)|([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})|((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|in|io|co|info|biz|app|dev|me|gov|edu|us|uk|ai|xyz|online|site|tech|store|link|live|news|blog|shop)(?![a-z])(?:\/[^\s]*)?)/gi;
    const tokens = [];
    let cursor = 0;
    let match;

    while ((match = pattern.exec(line)) !== null) {
      if (match.index > cursor) {
        tokens.push({ type: 'text', text: line.slice(cursor, match.index) });
      }

      if (match[1] && match[2]) {
        tokens.push({ type: 'link', text: match[1], href: match[2] });
      } else if (match[3]) {
        tokens.push({ type: 'code', text: match[3] });
      } else if (match[4]) {
        tokens.push({ type: 'bold', text: match[4] });
      } else if (match[5]) {
        tokens.push({ type: 'bold', text: match[5] });
      } else if (match[6]) {
        tokens.push({ type: 'italic', text: match[6] });
      } else if (match[7]) {
        tokens.push({ type: 'italic', text: match[7] });
      } else if (match[8]) {
        tokens.push({ type: 'underline', text: match[8] });
      } else if (match[9]) {
        tokens.push({ type: 'link', text: match[9], href: match[9] });
      } else if (match[10]) {
        // Bare email → mailto (normalizeLink adds the scheme).
        tokens.push({ type: 'link', text: match[10], href: match[10] });
      } else if (match[11]) {
        // Bare domain (example.com / .in / .org) → https (normalizeLink adds the scheme).
        tokens.push({ type: 'link', text: match[11], href: match[11] });
      }

      cursor = match.index + match[0].length;
    }

    if (cursor < line.length) {
      tokens.push({ type: 'text', text: line.slice(cursor) });
    }

    return tokens;
  }, []);

  const getParsedRichMessage = useCallback((rawValue) => {
    const cacheKey = String(rawValue ?? '');
    if (richParseCacheRef.current.has(cacheKey)) {
      return richParseCacheRef.current.get(cacheKey);
    }

    // Fenced ```code``` blocks are split out BEFORE sanitizing so shared code /
    // scripts keep their exact whitespace, newlines and symbols (sanitize would
    // strip <tags> and collapse blank runs). Code segments render verbatim in a
    // monospace block; only the surrounding text goes through the rich parser.
    const segments = [];
    const fencePattern = /```([\s\S]*?)```/g;
    let fenceCursor = 0;
    let fenceMatch;
    while ((fenceMatch = fencePattern.exec(cacheKey)) !== null) {
      if (fenceMatch.index > fenceCursor) {
        segments.push({ type: 'text', value: cacheKey.slice(fenceCursor, fenceMatch.index) });
      }
      const code = fenceMatch[1].replace(/^\n+/, '').replace(/\s+$/, '');
      if (code) segments.push({ type: 'code', code });
      fenceCursor = fenceMatch.index + fenceMatch[0].length;
    }
    if (fenceCursor < cacheKey.length) {
      segments.push({ type: 'text', value: cacheKey.slice(fenceCursor) });
    }

    let renderSegments = segments.map((seg) => {
      if (seg.type === 'code') return seg;
      const safe = sanitizeRichMessage(seg.value);
      return { type: 'text', safe, lines: safe.split('\n').map((line) => parseInlineTokens(line)) };
    });
    let hasCodeBlock = renderSegments.some((seg) => seg.type === 'code');

    // No fences but the whole message reads as code (Teams/Telegram-style
    // auto-detect): render it verbatim as one code block instead of running it
    // through the markdown parser (which would eat *, _, ` and mangle it).
    if (!hasCodeBlock && looksLikeCode(cacheKey)) {
      renderSegments = [{ type: 'code', code: cacheKey.replace(/^\n+/, '').replace(/\s+$/, '') }];
      hasCodeBlock = true;
    }

    const safeText = renderSegments
      .map((seg) => (seg.type === 'code' ? seg.code : seg.safe))
      .join('\n');
    const normalizedLines = safeText.split('\n');
    // `lines` keeps the flat text-only token view (getFirstLinkHref reads it).
    const lines = renderSegments
      .filter((seg) => seg.type === 'text')
      .flatMap((seg) => seg.lines);
    const shouldCollapse = safeText.length > RICH_TEXT_CHAR_LIMIT || normalizedLines.length > RICH_TEXT_COLLAPSED_LINES;

    const parsed = { safeText, lines, shouldCollapse, segments: renderSegments, hasCodeBlock };

    if (richParseCacheRef.current.size >= RICH_PARSE_CACHE_LIMIT) {
      const firstKey = richParseCacheRef.current.keys().next().value;
      if (firstKey != null) richParseCacheRef.current.delete(firstKey);
    }
    richParseCacheRef.current.set(cacheKey, parsed);
    return parsed;
  }, [parseInlineTokens, sanitizeRichMessage]);

  const normalizeLink = (rawLink = '') => {
    const value = String(rawLink || '').trim();
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    if (/^mailto:/i.test(value)) return value;
    if (/^www\./i.test(value)) return `https://${value}`;
    // Bare email → mailto: so the phone opens the mail app (WhatsApp parity).
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return `mailto:${value}`;
    // Bare domain (example.com/.in/.org …) → default to https.
    return `https://${value}`;
  };

  const handleOpenLink = useCallback(async (rawLink) => {
    try {
      const next = normalizeLink(rawLink);
      if (!next) return;
      const canOpen = await Linking.canOpenURL(next);
      if (!canOpen) return;
      await Linking.openURL(next);
    } catch (error) {
      console.warn('Unable to open link', error?.message || error);
    }
  }, []);

  // First previewable (http/https) link in a message, reusing the SAME parsed
  // tokens that render the tappable link — so the preview card targets exactly
  // the link the user sees. Returns null when the text has no web link.
  const getFirstLinkHref = useCallback((rawText) => {
    try {
      const { lines } = getParsedRichMessage(rawText);
      for (const line of lines) {
        for (const tok of line) {
          if (tok?.type === 'link' && tok.href) {
            const href = normalizeLink(tok.href);
            if (/^https?:\/\//i.test(href)) return href; // skip mailto:/tel:
          }
        }
      }
    } catch (_) { /* no-op */ }
    return null;
  }, [getParsedRichMessage]);

  const toggleReadMore = useCallback((messageKey) => {
    if (!messageKey) return;
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setExpandedRichMessages((prev) => ({
      ...prev,
      [messageKey]: !prev[messageKey],
    }));
  }, []);

  // Helper: split a text string on @mention boundaries for highlighting
  // WhatsApp names a mention for the VIEWER, not for whoever typed it: a saved
  // contact shows as "@Priyansh", an unsaved one as "@~Brijesh" (the tilde marks
  // the person's own profile name rather than a name you chose), and someone
  // hiding their details as "@jangid". The raw "@name" the sender typed is only
  // the anchor — what gets drawn is resolved per viewer from the same address
  // book the group sender label uses, so the two always agree.
  const mentionLabelFor = (mention) => {
    const stored = String(mention?.displayName || '').replace(/^@+/, '').trim();
    const uid = mention?.userId ? String(mention.userId) : null;
    if (!uid) return stored ? `@${stored}` : null;

    const member = groupMembersMap?.[uid] || {};
    const peer = !chatData?.isGroup ? chatData?.peerUser : null;
    const phone = member.mobileNumber || peer?.mobileNumber || peer?.mobile?.number || null;
    const pushName = member.fullName || peer?.fullName || stored;
    const hideContact = Boolean(
      member.hideContact ?? peer?.hideContact ?? peer?.privacySettings?.hideContact,
    );
    const username = member.userName || peer?.userName || null;

    // `pushNameOf` returns "~Name" ONLY for an unsaved, non-hidden peer and null
    // otherwise — exactly the tilde rule — so it is the first choice, with the
    // canonical resolver (saved name → number → "@handle") behind it.
    const tilde = resolveContactPushName({ userId: uid, phone, pushName, username, hideContact });
    const label = tilde
      || resolveContactName(uid, pushName || stored, phone, { username, hideContact });

    const text = String(label || stored || '').trim();
    if (!text) return null;
    // A hidden peer already resolves to "@handle"; don't prefix a second "@".
    return text.startsWith('@') ? text : `@${text}`;
  };

  // Renders ONE run of message text, highlighting only the "@name" tokens
  // inside it. Everything else keeps the ordinary bubble style — "@User Ballu
  // hi" is a single bold token followed by a plain " hi".
  //
  // Segmentation lives in utils/mentions so the sender's optimistic bubble and
  // the receiver's reloaded one cannot drift apart; this function only decides
  // how a segment LOOKS and what label it shows.
  const renderTextWithMentions = (textStr, mentions, baseColor, mentionColor, keyPrefix) => {
    const segments = splitTextOnMentions(textStr, mentions);
    if (segments.length === 0) return null;
    if (segments.length === 1 && segments[0].type === 'text') {
      return <Text style={{ color: baseColor }}>{segments[0].content}</Text>;
    }

    return segments.map((seg, i) => {
      if (seg.type !== 'mention') {
        return <Text key={`${keyPrefix}_t${i}`} style={{ color: baseColor }}>{seg.content}</Text>;
      }
      return (
        <Text
          key={`${keyPrefix}_m${i}`}
          style={{
            color: mentionColor,
            // fontWeight, not just the family: the Roboto files are never
            // registered (App.js imports useFonts but never calls it), so
            // 'Roboto-SemiBold' alone silently fell back to the regular face
            // and the mention rendered at the same weight as the message.
            fontFamily: 'Roboto-Bold',
            fontWeight: '700',
          }}
        >
          {/* The token in `text` is the anchor; the LABEL is re-resolved from
              this viewer's address book, so the same message reads "@Priyansh"
              for one person and "@~Brijesh" for another. */}
          {mentionLabelFor(seg) || seg.content}
        </Text>
      );
    });
  };

  const renderRichMessageText = (msg, isMyMessage, messageKey, translatedText) => {
    // `translatedText` arrives already resolved from list-level state, so the
    // whole row lays out with the final string (see the translation state
    // above). msg.text itself is never overwritten — this is display only.
    const displayText = (typeof translatedText === 'string' && translatedText.trim())
      ? translatedText
      : (msg?.text || '');
    const parsed = getParsedRichMessage(displayText);
    const isExpanded = Boolean(expandedRichMessages[messageKey]);
    const measuredLineCount = Number(measuredLineCountsRef.current[messageKey] ?? (richMessageLineCountsRef.current || {})[messageKey] ?? 0);
    const showReadMore = measuredLineCount > RICH_TEXT_COLLAPSED_LINES;
    // Roboto has no Devanagari/Bengali/Tamil/Arabic/Thai/CJK glyphs, so a
    // translated bubble must hand those scripts to the platform font instead of
    // forcing a family that cannot draw them.
    const bodyFont = needsSystemFont(displayText) ? undefined : 'Roboto-Regular';

    const baseColor = isMyMessage ? outPal.text : theme.colors.bubbleReceivedText;
    const linkColor = isMyMessage ? outPal.link : theme.colors.link;
    const mentionColor = linkColor;
    // Metadata first. The roster fallback covers rows that reached this device
    // without it — anything stored before the ingest carried the array, or a
    // server that doesn't echo it back — by matching "@name" against the
    // members of THIS conversation. It can only ever miss, never mislabel.
    const msgMentions = mentionsOf(msg)
      || (isGroupChat ? inferMentionsFromText(displayText, groupMembersMap) : null);

    const handleMeasureLayout = (event) => {
      const lineCount = event?.nativeEvent?.lines?.length || 0;
      const prevCount = measuredLineCountsRef.current[messageKey];
      if (prevCount === lineCount) return;
      measuredLineCountsRef.current[messageKey] = lineCount;
      // Only crossing the "Read more" threshold changes what the row shows.
      // Committing every measurement to state re-rendered the whole ChatScreen
      // twice per sent message (once under the temp id, again after the server
      // id swap) for a short text that never shows "Read more".
      const wasLong = Number(prevCount || 0) > RICH_TEXT_COLLAPSED_LINES;
      const isLong = lineCount > RICH_TEXT_COLLAPSED_LINES;
      if (wasLong === isLong && prevCount !== undefined) return;
      if (!isLong && prevCount === undefined) return;
      setRichMessageLineCounts((prev) => {
        if (prev[messageKey] === lineCount) return prev;
        return { ...prev, [messageKey]: lineCount };
      });
    };

    const renderInlineTokens = (linesOverride, keySuffix = '') => (
      (linesOverride || parsed.lines).map((lineTokens, lineIndex) => (
        <Text key={`line_${messageKey}${keySuffix}_${lineIndex}`}>
          {(lineTokens.length === 0 ? [{ type: 'text', text: ' ' }] : lineTokens).map((token, tokenIndex) => {
            const key = `token_${messageKey}${keySuffix}_${lineIndex}_${tokenIndex}`;
            if (token.type === 'link') {
              return (
                <Text
                  key={key}
                  onPress={() => handleOpenLink(token.href)}
                  style={{
                    color: linkColor,
                    textDecorationLine: 'underline',
                    fontFamily: 'Roboto-Medium',
                  }}
                >
                  {token.text}
                </Text>
              );
            }
            if (token.type === 'code') {
              return (
                <Text
                  key={key}
                  style={{
                    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                    backgroundColor: withAlpha(baseColor, 0.12),
                    color: baseColor,
                  }}
                >
                  {token.text}
                </Text>
              );
            }
            if (token.type === 'bold') {
              return (
                <Text key={key} style={{ fontFamily: 'Roboto-SemiBold', color: baseColor }}>
                  {token.text}
                </Text>
              );
            }
            if (token.type === 'italic') {
              return (
                <Text key={key} style={{ fontFamily: bodyFont, fontStyle: 'italic', color: baseColor }}>
                  {token.text}
                </Text>
              );
            }
            if (token.type === 'underline') {
              return (
                <Text key={key} style={{ textDecorationLine: 'underline', color: baseColor }}>
                  {token.text}
                </Text>
              );
            }
            return (
              <Text key={key} style={{ color: baseColor }}>
                {msgMentions ? renderTextWithMentions(token.text, msgMentions, baseColor, mentionColor, key) : token.text}
              </Text>
            );
          })}
          {lineIndex < parsed.lines.length - 1 ? '\n' : ''}
        </Text>
      ))
    );

    // Message contains code (fenced ``` or auto-detected) → segment layout:
    // text parts go through the normal rich renderer, code parts render
    // VERBATIM (exact whitespace/newlines preserved) in a monospace card.
    // No Read-More here — truncating shared code mid-block would corrupt it.
    if (parsed.hasCodeBlock) {
      return (
        <View>
          {parsed.segments.map((seg, segIndex) => {
            if (seg.type === 'code') {
              return (
                <View
                  key={`codeblock_${messageKey}_${segIndex}`}
                  style={{
                    backgroundColor: withAlpha(baseColor, isMyMessage ? 0.10 : 0.07),
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    marginVertical: 4,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: withAlpha(baseColor, 0.18),
                  }}
                >
                  <Text
                    selectable
                    style={{
                      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                      fontSize: 12.5,
                      lineHeight: 18,
                      color: baseColor,
                    }}
                  >
                    {seg.code}
                  </Text>
                </View>
              );
            }
            // Skip whitespace-only text segments between/around code blocks so
            // the bubble doesn't get stray empty lines.
            if (!seg.safe || !seg.safe.trim()) return null;
            return (
              <Text
                key={`textseg_${messageKey}_${segIndex}`}
                maxFontSizeMultiplier={1.5}
                style={{ fontSize: 15, color: baseColor, fontFamily: bodyFont, lineHeight: 22 }}
              >
                {renderInlineTokens(seg.lines, `_s${segIndex}`)}
              </Text>
            );
          })}
        </View>
      );
    }

    return (
      <View>
        <Text
          onTextLayout={handleMeasureLayout}
          maxFontSizeMultiplier={1.5}
          style={{
            position: 'absolute',
            opacity: 0,
            zIndex: -1,
            fontSize: 15,
            color: baseColor,
            fontFamily: bodyFont,
            lineHeight: 22,
          }}
        >
          {renderInlineTokens()}
        </Text>

        <Text
          maxFontSizeMultiplier={1.5}
          numberOfLines={!isExpanded && showReadMore ? RICH_TEXT_COLLAPSED_LINES : undefined}
          ellipsizeMode="tail"
          style={{
            fontSize: 15,
            color: baseColor,
            fontFamily: bodyFont,
            lineHeight: 22,
          }}
        >
          {renderInlineTokens()}
        </Text>

        {showReadMore && (
          <TouchableOpacity
            onPress={() => toggleReadMore(messageKey)}
            activeOpacity={0.75}
            style={{ alignSelf: 'flex-start', marginTop: 6, paddingVertical: 2, paddingRight: 8 }}
            accessibilityRole="button"
            accessibilityLabel={isExpanded ? 'Read less message' : 'Read more message'}
          >
            <Text
              style={{
                fontSize: 12,
                fontFamily: 'Roboto-Medium',
                color: isMyMessage ? outPal.link : theme.colors.link,
                textDecorationLine: 'underline',
              }}
            >
              {isExpanded ? 'Read Less' : 'Read More'}
            </Text>
          </TouchableOpacity>
        )}
      </View>
    );
  };

  // WhatsApp delivery ticks (single/double check, blue on read). Shared by the
  // inline text-bubble footer and the bottom status row.
  const renderTicks = (msg, { size = TICK_SIZE } = {}) => (
    <MessageTicks
      status={msg?.status}
      colors={tickColors}
      size={size}
      onRetry={msg?.status === 'failed' ? () => resendMessage(msg) : undefined}
    />
  );

  // The "edited · 10:56 AM ✓✓" footer. `inline` floats it into the bottom-right
  // of a text bubble (WhatsApp tucks the meta onto the last line of text).
  const renderMessageMeta = (msg, isMyMessage, { inline = false } = {}) => {
    const showEdited = Boolean(msg?.isEdited || msg?.editedAt || msg?.edited);
    const metaColor = isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta;
    // A freshly-sent (optimistic) message may not have `time` populated yet —
    // derive it from the timestamp so the bubble never renders as bare text with
    // no time (the "sometimes it just shows the message" glitch). Mirrors the
    // same fallback CallMessageBubble already uses.
    const timeText = msg?.time
      || ((msg?.timestamp || msg?.createdAt) ? moment(msg.timestamp || msg.createdAt).format('hh:mm A') : '');
    return (
      <View
        style={[
          { flexDirection: 'row', alignItems: 'center', gap: 3 },
          inline
            ? { marginLeft: 'auto', paddingLeft: 10, marginBottom: -1 }
            : { justifyContent: 'flex-end', marginTop: 1 },
        ]}
      >
        {showEdited && (
          <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 11.5, color: metaColor, fontFamily: 'Roboto-Regular', fontStyle: 'italic' }}>
            edited
          </Text>
        )}
        <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 11.5, lineHeight: 14, color: metaColor, fontFamily: 'Roboto-Regular' }}>{timeText}</Text>
        {isMyMessage && renderTicks(msg)}
      </View>
    );
  };

  const renderMediaOverlay = ({ msg, status, progress, isVideo = false }) => {
    const mediaInfo = resolveMediaInfo(msg);
    const isDownloading = status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING;
    const isDownloadPaused = status === MEDIA_DOWNLOAD_STATUS.PAUSED;
    const isFailed = status === MEDIA_DOWNLOAD_STATUS.FAILED;

    if (String(msg?.mediaStatus || '') === 'unavailable') {
      return (
        <View style={unavailableStyles.overlay} pointerEvents="none">
          <View style={unavailableStyles.disc}>
            <Ionicons name="alert-circle-outline" size={22} color="#fff" />
          </View>
          <View style={unavailableStyles.card}>
            <Text style={unavailableStyles.title}>File unavailable</Text>
            <Text style={unavailableStyles.reason} numberOfLines={2}>
              {unavailableReasonText(msg?.mediaUnavailableReason)}
            </Text>
          </View>
        </View>
      );
    }

    return (
      <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
        {/* WhatsApp-style download button */}
        {(isDownloading || isDownloadPaused) ? (
          <View style={{ alignItems: 'center' }}>
            <UploadRing
              percent={Math.max(2, Math.round((progress || 0) * 100))}
              size={48}
              paused={isDownloadPaused}
              onPause={() => handlePauseDownload(msg)}
              onResume={() => handleResumeDownload(msg)}
              onCancel={() => handleCancelDownload(msg)}
            />
            <View style={{ backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3, marginTop: 6 }}>
              <Text style={{ color: '#fff', fontSize: 10, fontFamily: 'Roboto-Medium' }}>
                {mediaInfo.sizeLabel}
              </Text>
            </View>
          </View>
        ) : (
          <View style={{ alignItems: 'center' }}>
            <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(0,0,0,0.55)', alignItems: 'center', justifyContent: 'center' }}>
              <Ionicons name={isFailed ? 'refresh' : 'arrow-down'} size={22} color="#fff" />
            </View>
            <View style={{ backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3, marginTop: 6 }}>
              <Text style={{ color: '#fff', fontSize: 10, fontFamily: 'Roboto-Medium' }}>
                {mediaInfo.sizeLabel}
              </Text>
            </View>
          </View>
        )}
      </View>
    );
  };

  const renderMediaTimeOverlay = (msg, isMyMessage = false) => {
    const edited = Boolean(msg?.isEdited || msg?.editedAt || msg?.edited);

    const renderTick = () => {
      if (!isMyMessage) return null;
      // Media overlay sits on a dark scrim over the photo, so it uses the
      // media* tick tokens (light neutral / bright blue / soft red).
      return (
        <MessageTicks
          status={msg?.status}
          colors={tickColors}
          size={15}
          variant="media"
          style={{ marginLeft: 3 }}
          onRetry={(msg?.status === 'failed' || msg?.status === 'cancelled') ? () => resendMessage(msg) : undefined}
        />
      );
    };

    return (
    <View
      style={{
        position: 'absolute',
        right: 8,
        bottom: 7,
        backgroundColor: 'rgba(0,0,0,0.6)',
        borderRadius: 8,
        paddingHorizontal: 6,
        paddingVertical: 2,
        flexDirection: 'row',
        alignItems: 'center',
      }}
    >
      {edited && (
        <Text maxFontSizeMultiplier={1.2} style={{ color: 'rgba(255,255,255,0.92)', fontSize: 11, marginRight: 3, fontFamily: 'Roboto-Regular' }}>
          edited
        </Text>
      )}
      <Text maxFontSizeMultiplier={1.2} style={{ color: '#fff', fontSize: 11, fontFamily: 'Roboto-Medium' }}>{msg?.time}</Text>
      {renderTick()}
    </View>
    );
  };

  // Long-press on ANY bubble (text, media, album, call log, …) opens the same
  // anchored action popover: a quick-reaction pill over a card of actions.
  // Media-file specific actions (share / save) still live in the fullscreen
  // viewer's header.
  //
  // While a multi-select is already running, a long press behaves like a tap
  // and toggles the row instead — the selection toolbar owns the actions then.
  const openMessageActionsFor = (msg) => {
    const key = getMessageKey(msg);
    if (!key) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);

    if ((selectedMessage?.length || 0) > 0) {
      handleToggleSelectMessages(key);
      return;
    }

    const isMine = isOutgoingMessage(msg, currentUserId);
    const open = (rect) => {
      setMenuFor({ msg, key, isMyMessage: isMine, rect });
      setReactionMsgId(key);
    };

    const row = messageRowRefs.current[key];
    if (row?.measureInWindow) {
      // measureInWindow gives WINDOW coordinates, which is exactly what the
      // statusBarTranslucent Modal overlay is laid out in.
      row.measureInWindow((x, y, width, height) => {
        if (typeof y !== 'number' || Number.isNaN(y)) {
          open(null);
          return;
        }
        open({ x: x || 0, y, width: width || SCREEN_WIDTH, height: height || 0 });
      });
      return;
    }
    open(null);
  };

  const renderImageMessage = (msg, isMyMessage, progress, messageKey, downloadState) => {
    const imageStyle = getAdaptiveMediaStyle(msg, 200, 220);
    const sendingProgress = resolveUploadProgress(msg);
    const downloaded = isMediaDownloaded(msg);
    const downloadedUri = downloaded ? resolveDownloadedUri(msg) : null;
    // A file the user deleted from the gallery/Photos keeps the download
    // manager's DOWNLOADED state for the session — which drew an EMPTY overlay
    // (no download arrow). Gone media reads as not downloaded.
    const status = isMediaGone(msg)
      ? MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED
      : normalizeDownloadStatus(downloadState?.status);
    const mediaInfo = resolveMediaInfo(msg);

    // Remote https URL (server thumbnail / full media) — the fallback when the
    // local downloaded file is missing or unreadable (common on the iOS
    // simulator after reinstalls, where the app container path goes stale).
    // A freshly re-signed URL (set by healExpiredMediaUrl after a 403) wins over
    // the stored one, which may be an expired signed URL.
    const healMediaId = getResolvedMediaId(msg);
    const healedUrl = healMediaId ? resolvedFullUrlRef.current[healMediaId] : null;
    const remoteImageSourceRaw = toSecureMediaUri(healedUrl || getServerThumbnailUrl(msg) || msg?.mediaUrl);
    // After a download the row's url fields can hold the local file path too;
    // for media deleted from the device only a real server URL is usable.
    const remoteImageSource = (isMediaGone(msg) && !/^https?:\/\//i.test(String(remoteImageSourceRaw || '')))
      ? null
      : remoteImageSourceRaw;
    // Deleted from the device/gallery: never point at the dead file (expo-image
    // kept painting it SHARP from its memory cache while the blur layer, which
    // has to decode the file, came up empty) — only the server thumbnail,
    // shown blurred behind the download button, like WhatsApp.
    const goneFromDevice = isMediaGone(msg);
    const localImageSource = goneFromDevice ? null : toSecureMediaUri(isMyMessage
      ? (msg.localUri || resolveCachedThumbnailUrl(msg) || msg.mediaUrl)
      : (downloadedUri || resolveCachedThumbnailUrl(msg)));
    // If THIS local file already failed to render, use the remote URL. Keyed
    // by the failed path, not a boolean: a download moves the file into the
    // shared media folder, so the bubble briefly tries the old (now gone)
    // private path — a boolean then pinned it to the remote URL forever (blank
    // bubble). A new local path gets tried again.
    const localFailed = Boolean(localImageSource) && failedLocalMedia[messageKey] === localImageSource;
    const imageSource = (localFailed && remoteImageSource)
      ? remoteImageSource
      : (localImageSource || remoteImageSource);
    const onImageLoadError = () => {
      if (!localFailed && localImageSource && remoteImageSource && imageSource !== remoteImageSource) {
        // Step 1: fall back from the (missing/unreadable) local file to remote.
        setFailedLocalMedia(prev => (prev[messageKey] === localImageSource ? prev : { ...prev, [messageKey]: localImageSource }));
        return;
      }
      // Step 2: the remote (or only) source also errored — most likely an
      // expired signed URL. Re-resolve a fresh one once and swap it in.
      healExpiredMediaUrl(msg);
    };
    const shouldRenderThumbnail = Boolean(imageSource);
    const isDownloading = status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING;
    // Privacy gate: BlurGateImage cross-fades a constant-blur layer out with
    // real download progress (dynamic blurRadius blinked — not animatable).
    const isGated = !isMyMessage && !downloaded;

    const animationStyle = getMediaAnimationStyle(messageKey, !isMyMessage && shouldRenderThumbnail);

    if (!imageSource) {
      return (
        <TouchableOpacity
          onPress={() => !isMyMessage && handleDownloadWithPersistence(msg)}
          style={[imageStyle, { backgroundColor: theme.colors.menuBackground, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: theme.colors.borderColor }]}
          activeOpacity={0.85}
        >
          <Ionicons name="image-outline" size={34} color={theme.colors.placeHolderTextColor} />
          {!isMyMessage && (
            <Text style={{ fontSize: 11, color: theme.colors.placeHolderTextColor, marginTop: 6 }}>
              {mediaInfo.sizeLabel}
            </Text>
          )}
        </TouchableOpacity>
      );
    }

    return (
      <TouchableOpacity
        onPress={() => {
          if (isMyMessage || downloaded) {
            openMediaViewer(msg, downloadedUri || imageSource, 'image');
            return;
          }
          // Offline: start anyway — the download waits for the network and
          // resumes by itself (a silent no-op tap looked like a broken button).
          handleDownloadWithPersistence(msg);
        }}
        onLongPress={() => openMessageActionsFor(msg)}
        delayLongPress={300}
        activeOpacity={0.9}
        style={{ borderRadius: 12, overflow: 'hidden' }}
      >
        <Animated.View style={animationStyle}>
          {shouldRenderThumbnail ? (
            <BlurGateImage
              // Remount when the gate flips: a downloaded photo whose file the
              // user deleted (gallery) must come back FULLY blurred — the gate
              // opacity is seeded at mount, and an in-place flip left it sharp.
              key={isGated ? 'gated' : 'open'}
              uri={imageSource}
              style={imageStyle}
              resizeMode="cover"
              gated={isGated}
              active={isDownloading}
              paused={status === MEDIA_DOWNLOAD_STATUS.PAUSED}
              progress={progress}
              onError={onImageLoadError}
            />
          ) : (
            <View style={[imageStyle, { backgroundColor: theme.colors.menuBackground, alignItems: 'center', justifyContent: 'center' }]}>
              <Ionicons name="image-outline" size={30} color={theme.colors.placeHolderTextColor} />
            </View>
          )}
        </Animated.View>

        {isMyMessage && isMediaStillUploading(msg) && (
          <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.25)', alignItems: 'center', justifyContent: 'center' }}>
            <UploadRing
              percent={(sendingProgress || 0.02) * 100}
              size={48}
              paused={isUploadPausedFor(msg)}
              onPause={() => pauseMediaUpload(msg)}
              onResume={() => resumeMediaUpload(msg)}
              onCancel={() => cancelMediaUpload(msg)}
            />
          </View>
        )}

        {isMyMessage && (msg.status === 'failed' || msg.status === 'cancelled') && (
          <View style={retryStyles.overlay}>
            <TouchableOpacity
              onPress={() => resendMessage(msg)}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={retryStyles.center}
              activeOpacity={0.8}
            >
              <View style={retryStyles.disc}>
                <Ionicons name="refresh" size={22} color="#fff" />
              </View>
              <Text style={retryStyles.label}>{msg.status === 'failed' ? 'Failed • Tap to retry' : 'Retry'}</Text>
            </TouchableOpacity>
          </View>
        )}

        {!isMyMessage && !downloaded && renderMediaOverlay({ msg, status, progress, isVideo: false })}
        {renderMediaTimeOverlay(msg, isMyMessage)}
      </TouchableOpacity>
    );
  };

  const renderVideoMessage = (msg, isMyMessage, progress, messageKey, downloadState) => {
    const videoStyle = getAdaptiveMediaStyle(msg, 220, 140);
    const downloaded = isMediaDownloaded(msg);
    const downloadedUri = downloaded ? resolveDownloadedUri(msg) : null;
    // A file the user deleted from the gallery/Photos keeps the download
    // manager's DOWNLOADED state for the session — which drew an EMPTY overlay
    // (no download arrow). Gone media reads as not downloaded.
    const status = isMediaGone(msg)
      ? MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED
      : normalizeDownloadStatus(downloadState?.status);
    const sendingProgress = resolveUploadProgress(msg);
    const videoStillUploading = isMediaStillUploading(msg);
    const thumbnailSource = toSecureMediaUri(resolveCachedThumbnailUrl(msg));
    const shouldRenderThumbnail = Boolean(thumbnailSource || downloaded);
    const isDownloading = status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING;
    const isVideoGated = !isMyMessage && !downloaded;
    const animationStyle = getMediaAnimationStyle(`${messageKey}_video`, !isMyMessage && shouldRenderThumbnail);

    return (
      <TouchableOpacity
        onPress={() => {
          if (isMyMessage || downloaded) {
            openMediaViewer(msg, downloadedUri || msg.mediaUrl || msg.previewUrl, 'video');
            return;
          }
          // Offline: start anyway — the download waits for the network and
          // resumes by itself (a silent no-op tap looked like a broken button).
          handleDownloadWithPersistence(msg);
        }}
        onLongPress={() => openMessageActionsFor(msg)}
        delayLongPress={300}
        activeOpacity={0.9}
        style={[videoStyle, { overflow: 'hidden', backgroundColor: '#000' }]}
      >
        <Animated.View style={animationStyle}>
          {thumbnailSource && shouldRenderThumbnail ? (
            <BlurGateImage
              uri={thumbnailSource}
              style={videoStyle}
              resizeMode="cover"
              gated={isVideoGated}
              active={isDownloading}
              paused={status === MEDIA_DOWNLOAD_STATUS.PAUSED}
              progress={progress}
            />
          ) : (
            // No poster yet (local frame extracting / server thumbnail pending):
            // frosted blur placeholder — never a bare icon box, so the bubble
            // keeps its final look while the real thumbnail loads in.
            <View style={[videoStyle, { alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(120,130,135,0.35)', overflow: 'hidden' }]}>
              <BlurView
                intensity={30}
                tint="dark"
                experimentalBlurMethod="dimezisBlurView"
                style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 }}
              />
            </View>
          )}
        </Animated.View>

        {(isMyMessage || downloaded) && (
          <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: isMyMessage && videoStillUploading ? 'rgba(0,0,0,0.25)' : 'transparent' }}>
            {isMyMessage && videoStillUploading ? (
              <UploadRing
                percent={(sendingProgress || 0.02) * 100}
                size={48}
                paused={isUploadPausedFor(msg)}
                onPause={() => pauseMediaUpload(msg)}
                onResume={() => resumeMediaUpload(msg)}
                onCancel={() => cancelMediaUpload(msg)}
              />
            ) : isMyMessage && (msg.status === 'failed' || msg.status === 'cancelled') ? (
              <TouchableOpacity
                onPress={() => resendMessage(msg)}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                style={retryStyles.center}
                activeOpacity={0.8}
              >
                <View style={retryStyles.disc}>
                  <Ionicons name="refresh" size={22} color="#fff" />
                </View>
                <Text style={retryStyles.label}>{msg.status === 'failed' ? 'Failed • Tap to retry' : 'Retry'}</Text>
              </TouchableOpacity>
            ) : (
              <View style={{ backgroundColor: 'rgba(0,0,0,0.5)', width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="play" size={26} color="#fff" />
              </View>
            )}
          </View>
        )}

        {!isMyMessage && !downloaded && renderMediaOverlay({ msg, status, progress, isVideo: true })}
        {renderMediaTimeOverlay(msg, isMyMessage)}
      </TouchableOpacity>
    );
  };

  const renderAudioMessage = (msg, isMyMessage, progress, downloadState) => {
    const msgKey = msg?.serverMessageId || msg?.id || msg?.tempId;
    const isThisPlaying = playingAudioId === msgKey;
    return (
      <VoiceNoteLive active={isThisPlaying}>
        {(audioPlaybackStatus) => renderAudioMessageBody(msg, isMyMessage, progress, downloadState, audioPlaybackStatus)}
      </VoiceNoteLive>
    );
  };

  const renderAudioMessageBody = (msg, isMyMessage, progress, downloadState, audioPlaybackStatus) => {
    const dlStatus = normalizeDownloadStatus(downloadState?.status);
    const downloaded = isMediaDownloaded(msg);
    const sendingProgress = resolveUploadProgress(msg);
    const isUploading = isMyMessage && isMediaStillUploading(msg);
    const mediaInfo = resolveMediaInfo(msg);
    const msgKey = msg?.serverMessageId || msg?.id || msg?.tempId;
    const isThisPlaying = playingAudioId === msgKey;
    const isPlaying = isThisPlaying && audioPlaybackStatus.isPlaying;

    // Duration: from playback status (accurate) or from message meta
    const totalMs = (isThisPlaying && audioPlaybackStatus.durationMillis > 0)
      ? audioPlaybackStatus.durationMillis
      : Number(msg?.duration || msg?.mediaMeta?.duration || 0) * 1000;
    const positionMs = isThisPlaying ? (audioPlaybackStatus.positionMillis || 0) : 0;
    const seekRatio = totalMs > 0 ? positionMs / totalMs : 0;

    const formatMs = (ms) => {
      const sec = Math.floor(ms / 1000);
      return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    };

    const posLabel = isThisPlaying ? formatMs(positionMs) : '0:00';
    const durLabel = totalMs > 0 ? formatMs(totalMs) : '--:--';

    const isDownloading = dlStatus === MEDIA_DOWNLOAD_STATUS.DOWNLOADING;
    const isDownloadPausedState = dlStatus === MEDIA_DOWNLOAD_STATUS.PAUSED;
    // Received voice notes STREAM from the remote URL (WhatsApp-style) — no need
    // to download first, so the play button shows immediately.
    const remoteAudioUrl = toSecureMediaUri(msg?.mediaUrl);
    const canPlay = isMyMessage || downloaded || Boolean(remoteAudioUrl);
    // Ring colour of the avatar badge = the bubble it sits on.
    const bubbleColor = isMyMessage ? sentBubbleBg : theme.colors.bubbleReceived;
    const subColor = isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta;
    const trackBg = isMyMessage ? withAlpha(sentBubbleText, 0.28) : 'rgba(127,127,127,0.30)';
    const trackFill = isMyMessage ? sentBubbleText : theme.colors.link;
    const iconBg = isMyMessage ? withAlpha(sentBubbleText, 0.16) : (theme.colors.themeColor + '22');
    const iconColor = isMyMessage ? sentBubbleText : theme.colors.link;

    // Sender's avatar (with a mic badge) beside the waveform — mine on my
    // messages, the peer's / the group member's on received ones.
    const isGroupChat = chatData?.chatType === 'group' || chatData?.isGroup;
    const rawAvatar = isMyMessage
      ? myProfileImage
      : (isGroupChat
          ? (groupMembersMap?.[msg?.senderId]?.profileImage || null)
          : (chatData?.peerUser?.profileImage || chatData?.peerUser?.profilePicture || null));
    const avatarUri = rawAvatar ? toSecureMediaUri(rawAvatar) : null;

    const uploadFailed = isMyMessage && (msg.status === 'failed' || msg.status === 'cancelled');

    const handleTap = () => {
      if (msg.status === 'sending') return;
      if (uploadFailed) {
        // Retry the failed/cancelled upload (re-runs the persisted queue row —
        // a parked chunked session resumes from the server's receivedBytes).
        resendMessage(msg);
        return;
      }
      if (canPlay) {
        handlePlayAudio(msg);
        return;
      }
      if (isDownloading) return;
      // Offline taps queue too (waits for the network). Also the tap-to-retry path for FAILED downloads (re-enqueues).
      handleDownloadWithPersistence(msg);
    };

    return (
      <View style={{
        width: Math.min(MAX_MEDIA_BUBBLE_WIDTH, 288),
        borderRadius: 14,
        paddingVertical: 8,
        paddingHorizontal: 8,
        marginBottom: 4,
        overflow: 'hidden',
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          {/* Sender avatar + mic badge */}
          <View style={{ width: 44, height: 44, marginRight: 6 }}>
            <View style={{
              width: 44, height: 44, borderRadius: 22, overflow: 'hidden',
              backgroundColor: isMyMessage ? withAlpha(sentBubbleText, 0.16) : 'rgba(127,127,127,0.18)',
              alignItems: 'center', justifyContent: 'center',
            }}>
              {avatarUri
                ? <AppImage source={{ uri: avatarUri }} style={{ width: 44, height: 44 }} />
                : <Ionicons name="person" size={24} color={isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta} />}
            </View>
            <View style={{
              position: 'absolute', right: -2, bottom: -2,
              width: 18, height: 18, borderRadius: 9,
              backgroundColor: theme.colors.themeColor,
              alignItems: 'center', justifyContent: 'center',
              borderWidth: 1.5, borderColor: bubbleColor,
            }}>
              <Ionicons name="mic" size={10} color="#fff" />
            </View>
          </View>

          {/* Play/Pause/Download button */}
          <TouchableOpacity onPress={handleTap} activeOpacity={0.7}
            style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: iconBg, alignItems: 'center', justifyContent: 'center' }}>
            {isUploading
              ? <UploadRing
                  percent={(sendingProgress || 0.02) * 100}
                  size={36}
                  paused={isUploadPausedFor(msg)}
                  onPause={() => pauseMediaUpload(msg)}
                  onResume={() => resumeMediaUpload(msg)}
                  onCancel={() => cancelMediaUpload(msg)}
                />
              : uploadFailed
                ? <Ionicons name="refresh" size={20} color={iconColor} />
                : (isDownloading || isDownloadPausedState)
                  ? <UploadRing
                      percent={Math.round((progress || 0) * 100)}
                      size={36}
                      paused={isDownloadPausedState}
                      onPause={() => handlePauseDownload(msg)}
                      onResume={() => handleResumeDownload(msg)}
                      onCancel={() => handleCancelDownload(msg)}
                    />
                  : <Ionicons
                      name={canPlay
                        ? (isPlaying ? 'pause' : 'play')
                        : (dlStatus === MEDIA_DOWNLOAD_STATUS.FAILED ? 'refresh' : 'cloud-download')}
                      size={canPlay ? 21 : 18}
                      color={iconColor}
                      style={canPlay && !isPlaying ? { marginLeft: 2 } : undefined}
                    />
            }
          </TouchableOpacity>

          {/* Waveform + duration */}
          <AudioSeekBar
            seedKey={msgKey}
            isThisPlaying={isThisPlaying}
            isDownloading={isDownloading}
            totalMs={totalMs}
            seekRatio={seekRatio}
            progress={progress}
            trackBg={trackBg}
            trackFill={trackFill}
            subColor={subColor}
            posLabel={posLabel}
            durLabel={durLabel}
            dlStatus={dlStatus}
            onSeek={handleSeekAudio}
          />
        </View>
        {renderMediaTimeOverlay(msg, isMyMessage)}
      </View>
    );
  };

  const renderFileMessage = (msg, isMyMessage, progress, downloadState) => {
    const dlStatus = normalizeDownloadStatus(downloadState?.status);
    const downloaded = isMediaDownloaded(msg);
    const sendingProgress = resolveUploadProgress(msg);
    const mediaInfo = resolveMediaInfo(msg);
    const mime = getMimeType(msg);
    const fileName = mediaInfo.fileName || 'Document';

    // If this "file" is actually audio, render as audio player
    if (isAudioMime(mime) || isAudioByExtension(fileName)) {
      return renderAudioMessage(msg, isMyMessage, progress, downloadState);
    }

    const isDownloading = dlStatus === MEDIA_DOWNLOAD_STATUS.DOWNLOADING;
    const isDownloadPausedState = dlStatus === MEDIA_DOWNLOAD_STATUS.PAUSED;

    // File-type tile: solid tinted rounded-square with a white glyph
    // (WhatsApp-style), colored per extension.
    const ext = getExtFromName(fileName);
    let fileIcon = 'document-text';
    let fileIconColor = theme.colors.themeColor;
    if (ext === 'pdf') { fileIcon = 'document-text'; fileIconColor = '#E53935'; }
    else if (['doc', 'docx'].includes(ext)) { fileIcon = 'document-text'; fileIconColor = '#1565C0'; }
    else if (['xls', 'xlsx', 'csv'].includes(ext)) { fileIcon = 'grid'; fileIconColor = '#2E7D32'; }
    else if (['ppt', 'pptx'].includes(ext)) { fileIcon = 'easel'; fileIconColor = '#E65100'; }
    else if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) { fileIcon = 'file-tray-full'; fileIconColor = '#8D6E63'; }
    else if (['txt', 'md', 'rtf'].includes(ext)) { fileIcon = 'reader'; fileIconColor = '#607D8B'; }
    else if (['apk'].includes(ext)) { fileIcon = 'logo-android'; fileIconColor = '#43A047'; }

    // Inset panel tinted relative to the parent bubble (darker teal on sent,
    // subtle neutral on received) — WhatsApp parity instead of a flat menu card.
    const panelBg = isMyMessage
      ? withAlpha(sentBubbleText, 0.10)
      : (isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.045)');
    const nameColor = isMyMessage ? sentBubbleText : theme.colors.bubbleReceivedText;
    const metaColor = isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta;
    const extLabel = ext ? ext.toUpperCase() : '';

    const handleFileTap = async () => {
      if (msg.status === 'sending') return;

      // "Failed/Cancelled • Tap to retry" — actually retry the upload instead
      // of falling through to share (which has no file to share yet).
      if (isMyMessage && (msg.status === 'failed' || msg.status === 'cancelled')) {
        resendMessage(msg);
        return;
      }

      if (isMyMessage || downloaded) {
        await handleShareMedia(msg);
        return;
      }
      if (!isConnected) {
        Alert.alert('Offline', 'Connect to internet to download this file.');
        return;
      }
      // Single tap for documents (web parity): download AND save straight to
      // the device — no second "downloaded → tap again to save" step.
      const uri = await handleDownloadWithPersistence(msg);
      if (uri) await saveDocumentToDevice(msg, uri);
    };

    return (
      <TouchableOpacity
        onPress={handleFileTap}
        onLongPress={() => openMessageActionsFor(msg)}
        delayLongPress={300}
        style={{
          width: Math.min(320, MAX_MEDIA_BUBBLE_WIDTH),
          borderRadius: 14,
          marginBottom: 4,
          paddingVertical: 10,
          paddingHorizontal: 10,
          backgroundColor: panelBg,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
        }}
        activeOpacity={0.85}
      >
        <View style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: fileIconColor, alignItems: 'center', justifyContent: 'center' }}>
          {isMyMessage && (msg.status === 'failed' || msg.status === 'cancelled')
            ? <Ionicons name="refresh" size={24} color="#FFFFFF" />
            : isMyMessage && isMediaStillUploading(msg)
            ? <UploadRing
                percent={(sendingProgress || 0.02) * 100}
                size={38}
                paused={isUploadPausedFor(msg)}
                onPause={() => pauseMediaUpload(msg)}
                onResume={() => resumeMediaUpload(msg)}
                onCancel={() => cancelMediaUpload(msg)}
              />
            : (isDownloading || isDownloadPausedState)
              ? <UploadRing
                  percent={Math.round((progress || 0) * 100)}
                  size={38}
                  paused={isDownloadPausedState}
                  onPause={() => handlePauseDownload(msg)}
                  onResume={() => handleResumeDownload(msg)}
                  onCancel={() => handleCancelDownload(msg)}
                />
              : <Ionicons name={fileIcon} size={22} color="#FFFFFF" />}
        </View>

        <View style={{ flex: 1 }}>
          <Text style={{ color: nameColor, fontSize: 14, lineHeight: 18, fontFamily: 'Roboto-Medium' }} numberOfLines={2}>
            {fileName}
          </Text>

          {/* Download progress bar (kept visible, frozen, while paused) */}
          {(isDownloading || isDownloadPausedState) && (
            <View style={{ height: 3, borderRadius: 3, backgroundColor: isMyMessage ? withAlpha(sentBubbleText, 0.25) : 'rgba(127,127,127,0.25)', marginTop: 5, marginBottom: 1, overflow: 'hidden' }}>
              <View style={{ width: `${Math.round(Math.max(5, progress * 100))}%`, height: 3, borderRadius: 3, backgroundColor: isMyMessage ? sentBubbleText : fileIconColor }} />
            </View>
          )}

          {!isMyMessage && !downloaded && String(msg?.mediaStatus || '') === 'unavailable' ? (
            <Text style={unavailableStyles.fileLine} numberOfLines={2}>
              {`File unavailable • ${unavailableReasonText(msg?.mediaUnavailableReason)}`}
            </Text>
          ) : (
          <Text style={{ color: metaColor, fontSize: 11, marginTop: 3 }} numberOfLines={1}>
            {msg.status === 'sending'
              ? (isUploadPausedFor(msg)
                ? 'Upload paused'
                // A real server mediaId means the bytes are already there (a
                // forward, or an upload awaiting its ack) — nothing is uploading.
                : (isServerMediaId(msg?.mediaId) ? 'Sending…' : 'Uploading…'))
              : msg.status === 'failed'
                ? 'Failed • Tap to retry'
                : msg.status === 'cancelled'
                ? 'Cancelled • Tap to retry'
                : isMyMessage
                  ? `${mediaInfo.sizeLabel}${extLabel ? ` • ${extLabel}` : ''} • Tap to open`
                  : dlStatus === MEDIA_DOWNLOAD_STATUS.FAILED
                    ? 'Download failed • Tap to retry'
                    : isDownloadPausedState
                      ? 'Paused • Tap to resume'
                      : isDownloading
                        ? 'Downloading…'
                        : dlStatus === MEDIA_DOWNLOAD_STATUS.DOWNLOADED
                          ? `${mediaInfo.sizeLabel}${extLabel ? ` • ${extLabel}` : ''} • Tap to open`
                          : `${mediaInfo.sizeLabel}${extLabel ? ` • ${extLabel}` : ''} • Tap to download`}
          </Text>
          )}
          {!isConnected && !downloaded && !isMyMessage && (
            <Text style={{ color: '#D97706', fontSize: 10, marginTop: 2 }}>Offline</Text>
          )}
        </View>

        {/* Received & not yet downloaded → circular download affordance */}
        {!isMyMessage && !downloaded && dlStatus === MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED && (
          <View style={{
            width: 34, height: 34, borderRadius: 17,
            borderWidth: 1.5, borderColor: metaColor,
            alignItems: 'center', justifyContent: 'center',
          }}>
            <Ionicons name="arrow-down" size={18} color={metaColor} />
          </View>
        )}
        {/* Downloaded / own file → subtle open chevron */}
        {(isMyMessage || downloaded) && !isMediaStillUploading(msg) && msg.status !== 'failed' && msg.status !== 'cancelled' && (
          <Ionicons name="open-outline" size={18} color={metaColor} style={{ marginRight: 2 }} />
        )}
      </TouchableOpacity>
    );
  };

  // ── View Once bubble (WhatsApp parity — 4 states, never a thumbnail) ──────
  //  sent·unopened      filled ① + "Photo/Video"            (not tappable)
  //  sent·opened        dashed ○ + italic "Opened"           (not tappable)
  //  received·unopened  filled ① + label + size, OUTLINED    (tap to view)
  //  received·opened    dashed ○ + italic "Opened", muted    (not tappable)
  const renderViewOnceMessage = (msg, isMyMessage, progress = 0) => {
    const vo = msg.viewOnce || msg.payload?.viewOnce || {};
    const isVideoVO = vo.mediaType === 'video'
      || msg.type === 'video' || msg.mediaType === 'video';
    const label = isVideoVO ? 'Video' : 'Photo';
    const senderOpened = (Number(vo.openedCount) || 0) > 0;
    const localVO = viewOnceLocalStatus[String(msg.serverMessageId || msg.id || '')] || null;
    const myConsumed = localVO === 'opened' || localVO === 'expired'
      || vo.myStatus === 'opened' || vo.myStatus === 'expired' || vo.mediaDeleted;
    const consumed = isMyMessage ? senderOpened : myConsumed;
    const expiredForMe = !isMyMessage && vo.myStatus !== 'opened' && localVO !== 'opened'
      && (vo.mediaDeleted || vo.myStatus === 'expired' || localVO === 'expired');
    const tappable = !isMyMessage && !consumed;
    const groupCounter = isMyMessage && (Number(vo.totalRecipients) || 0) > 1
      ? ` ${Number(vo.openedCount) || 0}/${Number(vo.totalRecipients)}`
      : '';
    const baseColor = isMyMessage ? sentBubbleText : theme.colors.bubbleReceivedText;
    const mutedColor = isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta;
    const ringColor = consumed ? mutedColor : (tappable ? chatColor : baseColor);
    const sizeLabel = !isMyMessage && !consumed && vo.byteSize ? formatBytes(Number(vo.byteSize)) : null;
    // Sender upload state: while bytes are in flight the "1" circle BECOMES
    // the WhatsApp-style progress ring (real chunk-by-chunk percent from the
    // same uploadProgress feed every media bubble uses).
    const msgStatusVO = String(msg.status || '').toLowerCase();
    const isUploadingVO = isMyMessage
      && ['sending', 'uploading', 'queued'].includes(msgStatusVO);
    // IMPORTANT: read the UPLOAD feed (uploadProgress[tempId]), not the passed
    // `progress` — that one is resolveMediaProgress (downloads) and sits at 0
    // for the whole upload, which froze the ring.
    const uploadFraction = resolveUploadProgress(msg) || Number(progress) || 0;
    const uploadPct = Math.max(2, Math.round(uploadFraction * 100));

    // ── Uploading (sender): the ring IS the progress indicator ────────────
    if (isUploadingVO) {
      return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2, paddingRight: 4 }}>
          <UploadRing percent={uploadPct} size={26} color={chatColor} />
          <Text style={{ fontSize: 14, fontWeight: '500', color: baseColor }}>{label}</Text>
          <Text style={{ fontSize: 12, color: mutedColor }}>{`${uploadPct}%`}</Text>
        </View>
      );
    }

    // ── Consumed (both sides): quiet dashed ring + italic label ───────────
    if (consumed) {
      return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2, paddingRight: 4, opacity: 0.9 }}>
          <ViewOnceGlyph variant="dashed" color={mutedColor} size={24} />
          <Text style={{ fontSize: 14, fontStyle: 'italic', color: mutedColor }}>
            {expiredForMe ? 'Expired' : `Opened${groupCounter}`}
          </Text>
        </View>
      );
    }

    // ── Sent · unopened: half-solid/half-dashed ring, plain label ─────────
    if (isMyMessage) {
      return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2, paddingRight: 4 }}>
          <ViewOnceGlyph variant="half" color={baseColor} size={26} />
          <Text style={{ fontSize: 14, fontWeight: '500', color: baseColor }}>{label}</Text>
        </View>
      );
    }

    // ── Received · unopened: teal glyph + teal label, row tappable ────────
    return (
      <TouchableOpacity
        activeOpacity={0.6}
        onPress={() => openViewOnceMessage(msg)}
        onLongPress={() => openMessageActionsFor(msg)}
        accessibilityRole="button"
        accessibilityLabel={`View once ${label.toLowerCase()}, tap to view`}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2, paddingRight: 4 }}
      >
        <ViewOnceGlyph variant="solid" color={chatColor} size={26} />
        <Text style={{ fontSize: 14, fontWeight: '600', color: chatColor }}>{label}</Text>
        {sizeLabel ? (
          <Text style={{ fontSize: 12, color: mutedColor }}>{sizeLabel}</Text>
        ) : null}
      </TouchableOpacity>
    );
  };

  // Step 37: "Stop sharing" on my own live bubble (this phone or another of mine).
  const confirmStopLive = (msg) => {
    const ids = [msg?.serverMessageId, msg?.messageId, msg?._id, msg?.id, msg?.tempId, msg?.clientMessageId];
    Alert.alert('Stop sharing live location?', 'People in this chat will no longer see where you are.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Stop sharing',
        style: 'destructive',
        onPress: () => {
          stopLiveShare(ids).then((r) => {
            if (r && !r.ok && r.code && r.code !== 'LIVE_LOCATION_ENDED') {
              console.warn('[live-location] stop refused', r.code);
            }
          }).catch(() => {});
        },
      },
    ]);
  };

  // Step 38: a live share (running or ended) opens the in-app live map of
  // this chat — every live share in it, names resolved here (contact rules).
  const openLiveMap = (msg) => {
    const isGroupChat = chatData?.chatType === 'group' || chatData?.isGroup;
    const names = {};
    if (isGroupChat) {
      Object.entries(groupMembersMap || {}).slice(0, 400).forEach(([uid, m]) => {
        names[uid] = resolveContactName(uid, m?.fullName || 'Member', m?.mobileNumber,
          { username: m?.userName || null, hideContact: Boolean(m?.hideContact) });
      });
    } else {
      const peer = chatData?.peerUser;
      const peerId = peer?._id || chatData?.peerUserId;
      if (peerId) {
        names[peerId] = resolveContactName(peerId, peer?.fullName || peer?.name || 'Contact',
          peer?.mobileNumber || peer?.mobile?.number || peer?.phone || null,
          { username: peer?.userName || null, hideContact: Boolean(peer?.hideContact) });
      }
    }
    navigation.navigate('LiveLocationMap', {
      chatId: msg?.chatId || chatData?.chatId || chatData?._id || route?.params?.chatId,
      focusIds: [msg?.serverMessageId, msg?.messageId, msg?._id, msg?.id, msg?.tempId].filter(Boolean).map(String),
      names,
      currentUserId: currentUserId || null,
    });
  };

  const renderLocationMessage = (msg, isMyMessage) => {
    // Step 35: one reader for every source — server `location`, then
    // mediaMeta, then the coordinates in mediaUrl (old messages).
    const info = readLocation(msg);
    const meta = msg?.mediaMeta || msg?.payload?.mediaMeta || {};
    return (
      <LocationBubble
        latitude={info ? info.lat : null}
        longitude={info ? info.lng : null}
        address={info?.address || 'Shared location'}
        mapPreviewUrl={meta?.mapPreviewUrl || msg?.mediaUrl || ''}
        kind={info?.kind || 'current'}
        name={info?.name || null}
        liveUntil={info?.liveUntil || null}
        stoppedAt={info?.stoppedAt || null}
        onStopLive={isMyMessage && info?.kind === 'live' ? () => confirmStopLive(msg) : null}
        lastUpdatedAt={info?.lastUpdatedAt || null}
        onOpenLive={info?.kind === 'live' ? () => openLiveMap(msg) : null}
        isMyMessage={isMyMessage}
        time={msg?.time}
        status={msg?.status}
        isEdited={Boolean(msg?.isEdited || msg?.editedAt)}
        themeColors={theme.colors}
      />
    );
  };

  const renderContactMessage = (msg, isMyMessage) => {
    // Support both old format (mediaMeta.contactName) and new format (mediaMeta.fullName / contact)
    const meta = msg?.mediaMeta || msg?.payload?.mediaMeta || msg?.payload?.contact || {};
    const contact = msg?.payload?.contact || meta;
    const contactName = contact.fullName || meta.contactName || msg?.text || 'Contact';
    const countryCode = contact.countryCode || '';
    const mobileNumber = contact.mobileNumber || meta.phoneNumber || '';
    const displayPhone = countryCode ? `${countryCode} ${mobileNumber}` : mobileNumber;
    const profileImage = contact.profileImage || meta.avatar || msg?.mediaUrl || '';
    const isRegistered = contact.isRegistered === true;
    const contactUserId = contact.userId || null;

    const textColor = isMyMessage ? sentBubbleText : theme.colors.bubbleReceivedText;
    const subColor = isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta;
    const dividerColor = isMyMessage ? withAlpha(sentBubbleText, 0.18) : theme.colors.borderColor;
    const btnColor = isMyMessage ? outPal.link : theme.colors.link;

    const openContactDetail = () => {
      setContactViewer({ visible: true, data: { ...contact, fullName: contactName, countryCode, mobileNumber, profileImage, isRegistered, userId: contactUserId } });
    };

    const handleMessageContact = () => {
      if (!isRegistered || !contactUserId) return;
      // Navigate to chat with this registered user
      navigation.navigate('ChatScreen', {
        user: {
          _id: contactUserId,
          userId: contactUserId,
          id: contactUserId,
          name: contactName,
          fullName: contactName,
          profilePicture: profileImage,
        },
        chatId: null,
        hasExistingChat: false,
      });
    };

    const handleSaveContact = () => {
      Alert.alert(
        'Save Contact',
        `Do you want to save ${contactName} to your contacts?`,
        [
          {
            text: 'Cancel',
            style: 'cancel',
          },
          {
            text: 'OK',
            onPress: async () => {
              // Permission dialog can background the app — don't re-trigger the lock.
              suspendAppLock();
              try {
                let perm = await Contacts.getPermissionsAsync();
                if (perm.status !== 'granted') {
                  perm = await Contacts.requestPermissionsAsync();
                  if (perm.status !== 'granted') return;
                }
                const contactData = {
                  firstName: contactName,
                  phoneNumbers: [{ label: 'mobile', number: countryCode ? `${countryCode}${mobileNumber}` : mobileNumber }],
                };
                await Contacts.addContactAsync(contactData);
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                Alert.alert('Saved', `${contactName} has been saved to your contacts.`);
              } catch (error) {
                console.error('save contact error', error);
                Alert.alert('Error', 'Unable to save contact.');
              } finally {
                resumeAppLock();
              }
            },
          },
        ],
        { cancelable: true }
      );
    };

    return (
      <View style={{ width: Math.min(280, MAX_MEDIA_BUBBLE_WIDTH), borderRadius: 12, overflow: 'hidden' }}>
        {/* Contact card top — tappable */}
        <Pressable onPress={openContactDetail} style={{ flexDirection: 'row', alignItems: 'center', padding: 10 }}>
          <ContactAvatar
            uri={profileImage}
            size={46}
            iconSize={24}
            bgColor={isMyMessage ? withAlpha(sentBubbleText, 0.14) : (theme.colors.themeColor + '20')}
            iconColor={isMyMessage ? sentBubbleText : theme.colors.link}
          />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: textColor, fontFamily: 'Roboto-SemiBold', fontSize: 14 }} numberOfLines={1}>
              {contactName}
            </Text>
            <Text style={{ color: subColor, fontSize: 12, marginTop: 1 }} numberOfLines={1}>
              {displayPhone}
            </Text>
            {isRegistered && (
              <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.themeColor, marginRight: 4 }} />
                <Text maxFontSizeMultiplier={1.2} style={{ color: isMyMessage ? sentBubbleMeta : theme.colors.link, fontSize: 11, fontFamily: 'Roboto-Medium' }}>
                  On TalksTry
                </Text>
              </View>
            )}
          </View>
        </Pressable>

        {/* Divider + Action buttons (WhatsApp style) */}
        <View style={{ height: 0.5, backgroundColor: dividerColor }} />
        <View style={{ flexDirection: 'row' }}>
          {isRegistered && contactUserId && (
            <>
              {/* <Pressable
                onPress={handleMessageContact}
                style={{ flex: 1, paddingVertical: 10, alignItems: 'center', justifyContent: 'center' }}
              >
                <Text style={{ color: btnColor, fontFamily: 'Roboto-Medium', fontSize: 13 }}>Message</Text>
              </Pressable> */}
              <View style={{ width: 0.5, backgroundColor: dividerColor }} />
            </>
          )}
          <Pressable
            onPress={handleSaveContact}
            style={{ flex: 1, paddingVertical: 10, alignItems: 'center', justifyContent: 'center' }}
          >
            <Text style={{ color: btnColor, fontFamily: 'Roboto-Medium', fontSize: 13 }}>Save Contact</Text>
          </Pressable>
        </View>
        {renderMediaTimeOverlay(msg, isMyMessage)}
      </View>
    );
  };

  // Main message renderer
  // The array the FlatList is CURRENTLY rendering, readable from inside
  // renderChatsItem without adding it to that callback's dependency list.
  //
  // Two bugs met here and produced a date separator between nearly every
  // message (with the raw "2026-08-25" key as its label):
  //   1. the badge compared `msg` against `messages` — the FULL list — while
  //      the FlatList rendered a FILTERED subset (rows held back for
  //      translation). `index + 1` therefore pointed at a different message
  //      than the one drawn below, so same-day rows looked like day changes.
  //      How many rows were held back varied per chat open, which is why it
  //      only happened "sometimes". Nothing is filtered out any more — a
  //      waiting row shows TranslatingBubble instead of vanishing — but the ref
  //      still guards (2).
  //   2. renderChatsItem's dependency list never included `messages`, so even
  //      that comparison ran against a STALE array once new messages arrived.
  // A ref sidesteps both: it is written every render and read at draw time.
  const renderableMessagesRef = useRef([]);

  /**
   * Bubbles that are waiting on their translation right now.
   *
   * The requirement is "no intermediate original-language render": a message
   * must appear already in the reader's language, not appear in the sender's
   * and change a tick later.
   *
   * This USED to be done by filtering those rows out of the list until the
   * translation landed. That is what made a language switch look broken: the
   * thread emptied, then the messages came back in English, then — a beat
   * later — in the chosen language. The row now stays exactly where it is,
   * keeping its timestamp, ticks and reactions, and only its BODY is swapped
   * for TranslatingBubble until the real sentence is ready.
   *
   * Every entry carries a deadline (TRANSLATION_LOADER_MAX_MS). If translation
   * is slow, fails, or the on-device model is still downloading, the bubble
   * falls back to the sender's text: a message must NEVER be stuck behind a
   * loader.
   *
   * Live-arriving messages are placeholdered too, deliberately. The bubble
   * itself appears the instant the message does — only the sentence inside it
   * waits — so realtime is intact, and the reader is spared an English flash
   * followed by a swap.
   */
  const translatingKeys = useMemo(() => {
    if (!languageReady) return NO_TRANSLATING_KEYS;
    if (!Array.isArray(messages) || messages.length === 0) return NO_TRANSLATING_KEYS;

    const now = Date.now();
    let earliestDeadline = Infinity;
    const holds = translationHoldRef.current;
    const pending = new Set();

    messages.forEach((msg, index) => {
      const key = getMessageKey(msg, index);
      const slot = `${key}::${language}`;
      // Resolved one way or the other — drop any hold so the map stays small.
      if (messageTranslations[slot] != null) { holds.delete(slot); return; }
      if (translationSkipRef.current.has(slot)) { holds.delete(slot); return; }
      if (!shouldTranslateMessage(msg)) return;
      const body = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!body) return;
      if (peekTranslation(body, language, 'auto')) return;   // cache hit, paints translated
      // peek returning null is ambiguous — "not translated YET" and "will never
      // be translated" look identical. Ask the planner directly, or every
      // message already in the reader's own script would flash a loader for a
      // frame before the effect came back with "nothing to do".
      if (!willTranslate(body, language, 'auto')) return;

      const deadline = holds.get(slot) ?? (now + TRANSLATION_LOADER_MAX_MS);
      if (!holds.has(slot)) holds.set(slot, deadline);
      if (now >= deadline) return;                           // waited long enough
      earliestDeadline = Math.min(earliestDeadline, deadline);
      pending.add(key);
    });

    // Wake up exactly when the soonest deadline expires so those bubbles stop
    // waiting and show what the sender wrote.
    if (earliestDeadline !== Infinity) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = setTimeout(
        () => setTranslationHoldTick((n) => n + 1),
        Math.max(earliestDeadline - now, 16),
      );
    }
    // One shared empty Set keeps the identity stable, so a chat with nothing to
    // translate never re-renders its rows over this.
    return pending.size === 0 ? NO_TRANSLATING_KEYS : pending;
  }, [messages, language, languageReady, messageTranslations, translationHoldTick, shouldTranslateMessage]);

  useEffect(() => () => clearTimeout(holdTimerRef.current), []);

  // Nothing is withheld from the list any more (see translatingKeys above), so
  // the FlatList renders every message and the date-badge lookups below read
  // the very same array.
  const renderableMessages = useMemo(() => {
    if (!focusAnchorId || !Array.isArray(messages)) return messages;
    const i = messages.findIndex((m) => (
      sameId(m.serverMessageId, focusAnchorId) || sameId(m.id, focusAnchorId) || sameId(m.tempId, focusAnchorId)
    ));
    return i > 0 ? messages.slice(i) : messages;
  }, [messages, focusAnchorId]);
  // Grow the focus window toward the newest rows (called from handleScroll).
  const focusExpandAtRef = useRef(0);
  expandFocusRef.current = () => {
    if (!focusUserScrolledRef.current || scrollWalkActiveRef.current) return;
    const now = Date.now();
    if (focusExpandPendingRef.current && now - focusExpandPendingRef.current < 1200) return;
    if (now - focusExpandAtRef.current < 250) return;
    focusExpandAtRef.current = now;
    focusExpandPendingRef.current = now;
    const anchor = focusAnchorRef.current;
    const list = messages || [];
    const i = list.findIndex((m) => sameId(m.serverMessageId, anchor) || sameId(m.id, anchor) || sameId(m.tempId, anchor));
    const nextIdx = i - FOCUS_EXPAND_ROWS;
    if (i <= 0 || nextIdx <= 0) { focusAnchorRef.current = null; setFocusAnchorId(null); return; }
    const m = list[nextIdx];
    const key = m?.serverMessageId || m?.id || m?.tempId || null;
    // The row in the middle of the screen now; maintainVisibleContentPosition
    // should keep it there across the prepend, but on Android the first one
    // after a jump is often missed — then put it back by hand.
    const probe = walkProbeRef.current;
    const shown = messagesRef.current || [];
    const midIdx = probe.vMin >= 0 ? Math.round((probe.vMin + probe.vMax) / 2) : -1;
    const midRow = midIdx >= 0 ? shown[midIdx] : null;
    const midKey = midRow ? (midRow.serverMessageId || midRow.id || midRow.tempId) : null;
    focusAnchorRef.current = key;
    setFocusAnchorId(key);
    if (!midKey) return;
    const restore = (pass) => {
      const rows = messagesRef.current || [];
      const ni = rows.findIndex((r) => sameId(r.serverMessageId, midKey) || sameId(r.id, midKey) || sameId(r.tempId, midKey));
      if (ni < 0) return;
      const p = walkProbeRef.current;
      if (p.vMin >= 0 && ni >= p.vMin && ni <= p.vMax) return; // held
      if (isUserScrollingRef.current) return; // the user moved on
      try { flatListRef.current?.scrollToIndex({ index: ni, animated: false, viewPosition: 0.5 }); } catch {}
      if (pass < 2) setTimeout(() => restore(pass + 1), 160);
    };
    setTimeout(() => restore(0), 220);
  };
  // Latest list for the row renderer (neighbour grouping, reply-quote lookup):
  // rows are memoized now, so they must not read a list captured by an older
  // render of renderChatsItemBody.
  // The list AS SHOWN (focus window applied): row renderers and the scroll
  // walk work with FlatList indexes.
  const messagesRef = useRef(renderableMessages);
  messagesRef.current = renderableMessages;

  // Written every render so renderChatsItem never reads a stale array.
  renderableMessagesRef.current = Array.isArray(renderableMessages) ? renderableMessages : [];

  // The row body is a plain function re-created every render and reached through
  // a ref, so its callback identity (what MessageRow compares) is STABLE. It used
  // to be a useCallback over ~40 deps including the progress / audio-playback
  // maps, so every download tick or 60 ms voice-note position update gave every
  // mounted row a new `renderBody` and re-rendered all of them. Rows now
  // re-render only when their own inputs change (see rowCtx / rowExtra / liveSig
  // below). The body still reads the LATEST closure through the ref, so nothing
  // it reads can be stale.
  const renderChatsItemBodyImpl = ({ item: msg, index }) => {
    const messageKey = getMessageKey(msg);
    const isSelected = selectedMessage.some(sel => sameId(sel, messageKey));
    // Which side this row renders on. Resolved from the row's OWN participant
    // ids against the authenticated user (see utils/messageDirection), never
    // from a side that was frozen in at write time — so the answer is identical
    // on first paint, on reopen, and regardless of whether the user id or the
    // message resolved first.
    const isMyMessage = isOutgoingMessage(msg, currentUserId);
    const highlightedId = searchResults[currentSearchIndex]?.serverMessageId || searchResults[currentSearchIndex]?.id || searchResults[currentSearchIndex]?.tempId;
    const isSearchHighlighted = isSearching && searchResults.length > 0 && currentSearchIndex >= 0 && sameId(highlightedId, messageKey);
    // Match against every identifier the parent might have stored — same set
    // the reply-tap handler tries — so the highlight survives the temp→server
    // id swap that happens when an optimistic parent is acked.
    const isReplyHighlighted = replyHighlightId && (
      sameId(replyHighlightId, messageKey) ||
      sameId(replyHighlightId, msg?.serverMessageId) ||
      sameId(replyHighlightId, msg?.id) ||
      sameId(replyHighlightId, msg?.tempId) ||
      sameId(replyHighlightId, msg?.clientMessageId) ||
      sameId(replyHighlightId, msg?.messageId)
    );
    const isHighlighted = isSearchHighlighted || isReplyHighlighted;
    
    const progress = resolveMediaProgress(msg);
    const downloadState = resolveMediaState(msg);
    
    const deletedFor = msg?.deletedFor;
    const isDeletedForCurrentUser = Array.isArray(deletedFor)
      ? deletedFor.some((id) => sameId(id, currentUserId))
      : (typeof deletedFor === 'string' ? (deletedFor.toLowerCase() === 'everyone' || sameId(deletedFor, currentUserId)) : false);
    const isDeletedMessage = Boolean(msg?.isDeleted) || isDeletedForCurrentUser;
    // otp_2sv (org-2SV login codes in the read-only Talkstry channel) renders
    // with the system-message pill style — distinct from a normal chat bubble;
    // its text is server-redacted once the code is consumed/expired.
    const isSystemMessage = (msg?.type === 'system' || msg?.messageType === 'system'
      || msg?.type === 'otp_2sv' || msg?.messageType === 'otp_2sv') && !isDeletedMessage;
    // Own message deleted by us: always "You deleted this message". Older
    // catch-ups stored the generic text on our own tombstones; deletedBy (or,
    // when absent, sender = us — only the sender may delete for everyone)
    // tells us who did it.
    const deletedByMe = isMyMessage && (!msg?.deletedBy || String(msg.deletedBy) === String(currentUserId));
    const deletedText = deletedByMe
      ? 'You deleted this message'
      : (msg?.placeholderText || (isMyMessage ? 'You deleted this message' : 'This message was deleted'));

    // WhatsApp-style album: one message bubble carrying N attachments
    const isAlbum = (msg.type === 'album' || msg.messageType === 'album'
      || (Array.isArray(msg.mediaItems) && msg.mediaItems.length > 1)) && !isDeletedMessage;
    // View Once — metadata-only bubble; takes over the image/video branch.
    const isViewOnce = Boolean(msg.isViewOnce || msg.payload?.isViewOnce) && !isDeletedMessage && !isAlbum;
    const isImage = !isAlbum && !isViewOnce && (msg.type === 'image' || msg.mediaType === 'image' || msg.type === 'photo');
    const isVideo = !isAlbum && !isViewOnce && (msg.type === 'video' || msg.mediaType === 'video');
    const isAudio = msg.type === 'audio' || msg.mediaType === 'audio';
    const isFile = msg.type === 'file' || msg.type === 'document';
    const isLocation = msg.type === 'location' || msg.mediaType === 'location';
    const isContact = msg.type === 'contact' || msg.mediaType === 'contact';
    const isCall = (msg.type === 'call' || msg.messageType === 'call') && !isDeletedMessage;
    const isMediaMessage = isAlbum || isImage || isVideo || isAudio || isFile || isLocation || isContact;
    const inlineMediaTime = !isDeletedMessage && (isImage || isVideo || isAudio || isLocation || isContact);
    // Plain text bubbles tuck the time/ticks into the bottom-right of the last
    // line (WhatsApp footer). Other types keep the separate bottom meta row.
    const showInlineMeta = msg.type === 'text' && !isDeletedMessage;

    const dateBadgeKey = shouldShowDateAbove(msg, index, renderableMessagesRef.current);

    // ── Call log entry (audio/video call, missed/outgoing/incoming) ──
    if (isCall) {
      return (
        <React.Fragment>
          <View style={{ paddingHorizontal: 12, paddingVertical: 2 }}>
            <CallMessageBubble
              msg={msg}
              currentUserId={currentUserId}
              peer={chatData?.peerUser}
              chatId={chatData?.chatId || chatData?._id || route?.params?.chatId}
              timeText={msg?.time || (msg?.createdAt ? moment(msg.createdAt).format('hh:mm A') : '')}
              isGroup={isGroupChat}
              // A group thread has no single peer to ring back — hand the bubble
              // the same roster + intent the header call button uses. Omitted
              // (null) until the roster resolves, which leaves the bubble inert
              // rather than placing a call to a partial group.
              onCallBack={isGroupChat ? (media) => {
                const peers = groupCallPeersRef.current || [];
                if (!peers.length) return;
                const opts = {
                  groupId: chatData?.groupId || chatData?.group?._id || chatData?.chatId
                    || chatData?._id || route?.params?.chatId,
                  groupName: chatData?.chatName || chatData?.group?.name || chatData?.groupName,
                  chatId: chatData?.chatId || chatData?._id || route?.params?.chatId,
                  isGroup: true,
                };
                if (media === 'video') startGroupVideoCall?.(peers, opts);
                else startGroupAudioCall?.(peers, opts);
              } : null}
            />
          </View>
          {/* Badge LAST: the inverted list flips each cell, so the last child
              renders on top — same as the text-message row. */}
          {dateBadgeKey && renderDateBadge(dateBadgeKey)}
        </React.Fragment>
      );
    }

    // ── Business chat: the business's message, drawn like its template ──
    // Replaces the image/video/file/text branches (and their download gates);
    // the card draws its own time. Read-only: long-press opens the reduced
    // menu (Copy / Report / Delete for me), nothing else.
    if (isBusiness && !isMyMessage && !isDeletedMessage && !isViewOnce && !isSystemMessage) {
      const onBizLongPress = () => openMessageActionsFor(msg);
      return (
        <React.Fragment>
          <Pressable
            ref={(r) => {
              if (r) messageRowRefs.current[messageKey] = r;
              else delete messageRowRefs.current[messageKey];
            }}
            onLongPress={onBizLongPress}
            delayLongPress={300}
            style={{
              alignItems: 'flex-start',
              paddingTop: 8,
              paddingBottom: 1,
              paddingHorizontal: 12,
              backgroundColor: isHighlighted ? 'rgba(255, 193, 7, 0.15)' : 'transparent',
            }}
          >
            <BusinessMessageCard
              msg={msg}
              timeLabel={msg?.time || (msg?.createdAt ? moment(msg.createdAt).format('hh:mm A') : '')}
              theme={theme}
              renderBodyText={(text) => renderRichMessageText({ ...msg, text }, false, `${messageKey}:biz`, null)}
              onOpenImage={(m, uri) => openMediaViewer(m, uri, 'image')}
              onLongPress={onBizLongPress}
            />
          </Pressable>
          {dateBadgeKey && renderDateBadge(dateBadgeKey)}
        </React.Fragment>
      );
    }

    // ── System messages (group created, member joined/left/removed) ──
    if (isSystemMessage) {
      // Group action notices render from their STRUCTURED event, so every name
      // in the sentence follows THIS viewer's display rule (saved contact →
      // number → @handle → account name) rather than the actor's account name
      // that was frozen into `text` at write time. Rows written before the
      // event existed fall back to that text.
      const systemText = renderSystemMessage(msg, currentUserId) || msg?.text || msg?.content || '';

      // Org-2SV login code (read-only Talkstry Authenticator channel): a
      // RECEIVED-side (left-aligned) card — not a centered pill — with the CODE
      // highlighted big. Once the server redacts the message (consumed/expired)
      // there are no digits left and the same left card shows the plain text.
      const isOtpMsg = msg?.type === 'otp_2sv' || msg?.messageType === 'otp_2sv';
      if (isOtpMsg) {
        const otpCodeMatch = systemText.match(/\b(\d{4,8})\b/);
        const otpCode = otpCodeMatch ? otpCodeMatch[1] : null;
        const otpRestText = otpCode
          ? systemText.replace(otpCodeMatch[0], '').replace(/^\s*is\s+/, '').replace(/\s{2,}/g, ' ').trim()
          : systemText;
        const otpAccent = theme.colors.link;
        return (
          <React.Fragment>
            {/* Same geometry/colors as a normal RECEIVED text bubble (see the
                generic bubble below: radius 8, top-left tail 3, bubbleReceived token, same padding + shadow) — only the code
                line inside is highlighted. */}
            <View style={{ alignItems: 'flex-start', paddingVertical: 2, paddingHorizontal: 12 }}>
              <View style={{
                maxWidth: Math.min(Math.floor((winW - 24) * 0.8), BUBBLE_MAX_PX),
                borderRadius: 8,
                borderTopLeftRadius: 3,
                backgroundColor: theme.colors.bubbleReceived,
                paddingVertical: 6,
                paddingHorizontal: 9,
                shadowColor: theme.colors.shadow,
                shadowOffset: { width: 0, height: 1 },
                shadowOpacity: isDarkMode ? 0.2 : 0.08,
                shadowRadius: 1,
                elevation: 1,
              }}>
                {otpCode ? (
                  <>
                    <Text maxFontSizeMultiplier={1.5} style={{ fontSize: 15, color: theme.colors.bubbleReceivedText, fontFamily: 'Roboto-Regular', lineHeight: 22 }}>
                      <Text selectable style={{ color: otpAccent, fontFamily: 'Roboto-Bold', fontSize: 17, letterSpacing: 2 }}>{otpCode}</Text>
                      {otpRestText ? ` is ${otpRestText}` : ''}
                    </Text>
                  </>
                ) : (
                  <Text maxFontSizeMultiplier={1.5} style={{ fontSize: 15, color: theme.colors.bubbleReceivedText, fontFamily: 'Roboto-Regular', lineHeight: 22 }}>
                    {otpRestText}
                  </Text>
                )}
                <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 11.5, color: theme.colors.bubbleMeta, fontFamily: 'Roboto-Regular', alignSelf: 'flex-end', marginTop: 3 }}>
                  {msg?.time || (msg?.createdAt ? moment(msg.createdAt).format('hh:mm A') : '')}
                </Text>
              </View>
            </View>
            {dateBadgeKey && renderDateBadge(dateBadgeKey)}
          </React.Fragment>
        );
      }

      // Hide "created the group" system messages — the footer already shows this
      const isCreatedMsg = /created\s+(the\s+)?group/i.test(systemText);
      if (isCreatedMsg) return null;

      // Resolve any raw user IDs in system text to actual names
      const resolvedText = systemText.replace(/\b([a-f0-9]{24})\b/g, (match) => {
        return groupMembersMap?.[match]?.fullName || match;
      });

      // Screenshot notice: shown to BOTH sides. The stored text is neutral
      // ("Someone took a screenshot of this chat"), so name the actor per viewer —
      // "You" when this user took it, otherwise the peer's saved-contact/profile
      // name (the same one shown in the header).
      let systemDisplayText = resolvedText;
      const isGroupSys = Boolean(chatData?.chatType === 'group' || chatData?.isGroup);
      if (!isGroupSys && /screenshot/i.test(resolvedText)) {
        let actorName = null;
        if (isMyMessage) {
          actorName = 'You';
        } else {
          const peer = chatData?.peerUser;
          const peerId = peer?._id || chatData?.peerUserId;
          const peerName = resolveContactName(
            peerId,
            peer?.fullName || peer?.name || 'Someone',
            peer?.mobileNumber || peer?.mobile?.number || peer?.phone || null
          );
          if (peerName && peerName !== 'Someone') actorName = peerName;
        }
        if (actorName) {
          systemDisplayText = /\bsomeone\b/i.test(resolvedText)
            ? resolvedText.replace(/\bsomeone\b/i, actorName)
            : `${actorName} ${resolvedText}`;
          // "You took" — not "You took" vs "Someone took"; the verb already agrees.
        }
      }
      return (
        <React.Fragment>
          <View style={{ alignItems: 'center', paddingVertical: 3, paddingHorizontal: 30 }}>
            <View style={{ backgroundColor: theme.colors.systemBg, paddingHorizontal: 14, paddingVertical: 6, borderRadius: 10, maxWidth: '85%' }}>
              <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 12.5, lineHeight: 18, color: theme.colors.systemText, fontFamily: 'Roboto-Regular', textAlign: 'center' }}>
                {systemDisplayText}
              </Text>
            </View>
          </View>
          {dateBadgeKey && renderDateBadge(dateBadgeKey)}
        </React.Fragment>
      );
    }

    // Group chats only: show the SENDER's avatar beside RECEIVED messages.
    // Tapping it opens that member's profile. Own messages get no avatar.
    const isGroupChatRow = chatData?.chatType === 'group' || chatData?.isGroup;
    const isGroupReceived = !isMyMessage && isGroupChatRow && !isSystemMessage;

    // WhatsApp-style consecutive grouping: only the FIRST message in a run from
    // the same sender carries the avatar + name. In this inverted list the
    // message shown directly ABOVE (chronologically older) sits at index + 1.
    // A run restarts when the sender changes, a date divider splits the two, or
    // a significant time gap passes between them.
    const CONSECUTIVE_GROUP_GAP_MS = 5 * 60 * 1000; // 5 min restarts the run
    const _rowList = messagesRef.current || [];
    const olderMsg = index < _rowList.length - 1 ? _rowList[index + 1] : null;
    const olderIsSystemLike = !!olderMsg && (
      olderMsg?.type === 'system' || olderMsg?.messageType === 'system' ||
      olderMsg?.type === 'call' || olderMsg?.messageType === 'call'
    );
    const msgTsMs = (m) => {
      const raw = m?.timestamp || m?.createdAt || m?.updatedAt || m?.date || null;
      const t = raw ? new Date(raw).getTime() : NaN;
      return Number.isFinite(t) ? t : null;
    };
    const curTsMs = msgTsMs(msg);
    const olderTsMs = msgTsMs(olderMsg);
    const withinGroupGap = (curTsMs != null && olderTsMs != null)
      ? (curTsMs - olderTsMs) <= CONSECUTIVE_GROUP_GAP_MS
      : true;
    const continuesRun = isGroupReceived
      && !!olderMsg
      && !olderIsSystemLike
      && sameId(olderMsg.senderId, msg.senderId)
      && !dateBadgeKey
      && withinGroupGap;
    // Same-side run (any chat type): previous (older) message is from the same
    // sender, no date divider between and not system-like. Drives the tighter
    // consecutive gap (2dp) vs the larger sender-change gap (9dp) + tail corner.
    const continuesSideRun = !!olderMsg
      && !olderIsSystemLike
      && !dateBadgeKey
      && withinGroupGap
      && (isMyMessage
        ? isOutgoingMessage(olderMsg, currentUserId)
        : (!isOutgoingMessage(olderMsg, currentUserId) && (!isGroupChatRow || sameId(olderMsg.senderId, msg.senderId))));
    // Bubble max width: 80% of the row, capped on tablets (rows have 12dp
    // gutters; group-received rows also reserve the 36dp avatar column).
    const rowInnerW = winW - 24 - (isGroupReceived ? 36 : 0);
    const bubbleMaxW = Math.min(Math.floor(rowInnerW * 0.8), BUBBLE_MAX_PX);
    // First message of a run → show avatar + name. Follow-ups → bubble only.
    const showSenderAvatar = isGroupReceived && !continuesRun;
    const showSenderName = showSenderAvatar;
    const senderMeta = showSenderAvatar ? (groupMembersMap?.[msg.senderId] || {}) : {};
    const senderAvatarUri = senderMeta.profileImage ? toSecureMediaUri(senderMeta.profileImage) : null;
    // Always prefer the device's saved contact name for this user (registered
    // contact name). When they're NOT a saved contact, show their phone number
    // (passed as the 3rd arg), and only fall back to the backend/profile name
    // when no number is known — matching the contacts-app behaviour the user
    // expects in group chats.
    const senderLabel = resolveContactName(
      msg.senderId,
      senderMeta.fullName || msg.senderName || 'Member',
      senderMeta.mobileNumber,
      // Contact privacy — a hidden sender is "@handle" even to a member who has
      // them saved. Passing these was missing, so the branch never fired here.
      { username: senderMeta.userName || null, hideContact: Boolean(senderMeta.hideContact) },
    );
    // "~account name" for unsaved senders (null when the sender IS saved, or
    // when the server name is just the number again).
    const senderPushName = showSenderName
      ? resolveContactPushName({
          userId: msg.senderId,
          phone: senderMeta.mobileNumber,
          pushName: senderMeta.fullName || msg.senderName,
          // Both privacy signals. The roster can still be loading on first
          // paint, so these are empty for a moment — the resolver infers the
          // same thing from an "@handle" push name rather than relying on them.
          username: senderMeta.userName || null,
          hideContact: Boolean(senderMeta.hideContact),
        })
      : null;
    const openSenderProfile = () => {
      if (!msg.senderId) return;
      navigation.navigate('UserB', {
        item: {
          peerUser: { _id: msg.senderId, fullName: senderLabel, profileImage: senderMeta.profileImage || null },
          chatType: 'private',
        },
      });
    };

    return (
      <React.Fragment>
        <SwipeReplyRow isMyMessage={isMyMessage} disabled={isDeletedMessage || isSystemMessage || isBusiness} onReply={() => startReply(msg)}>
        <Pressable
          // The popover anchors to THIS row, so a long press on any child
          // (bubble, media, album cell) resolves to the same rect.
          ref={(r) => {
            if (r) messageRowRefs.current[messageKey] = r;
            else delete messageRowRefs.current[messageKey];
          }}
          onPress={() => {
            if (selectedMessage.length > 0) {
              handleToggleSelectMessages(messageKey);
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              return;
            }
            // Double-tap detection for quick heart react
            const now = Date.now();
            const lastTap = msg._lastTap || 0;
            msg._lastTap = now;
            if (now - lastTap < 350 && !isDeletedMessage && !isBusiness) {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              toggleReaction(messageKey, '❤️');
            }
          }}
          // System rows / date separators have no actions worth a menu.
          onLongPress={isSystemMessage ? undefined : () => openMessageActionsFor(msg)}
          delayLongPress={300}
          style={{
            flexDirection: isGroupReceived ? "row" : "column",
            alignItems: isGroupReceived ? "flex-start" : (isMyMessage ? "flex-end" : "flex-start"),
            paddingTop: continuesSideRun ? 1 : 8,
            paddingBottom: 1,
            paddingHorizontal: 12,
            backgroundColor: isSelected
              ? theme.colors.themeColor + '20'
              : isHighlighted 
                ? 'rgba(255, 193, 7, 0.15)' 
                : "transparent",
          }}
        >
          {showSenderAvatar ? (
            <TouchableOpacity onPress={openSenderProfile} activeOpacity={0.7} style={{ marginRight: 6, marginTop: 2 }}>
              <GroupSenderAvatar
                userId={msg.senderId}
                uri={senderAvatarUri}
                label={senderLabel}
                senderName={msg.senderName}
              />
            </TouchableOpacity>
          ) : isGroupReceived ? (
            // Consecutive same-sender message: reserve the avatar's footprint so
            // the bubble stays left-aligned under the run's first bubble.
            <View style={{ width: 30, marginRight: 6 }} />
          ) : null}
          {/* Column wrapper around bubble + reaction picker + pill. The picker
              and pill position themselves with alignSelf/stacking margins, so
              they MUST live in a column. In group-received rows the outer
              Pressable is a row ([avatar | bubble]); without this wrapper the
              picker/pill would render beside the bubble instead of above/below. */}
          <View style={
            isGroupReceived
              ? { flex: 1, alignItems: 'flex-start' }
              : { alignItems: isMyMessage ? 'flex-end' : 'flex-start' }
          }>
          <View style={{
            // WhatsApp bubble geometry: ~7.5px corners with a small tail at the
            // TOP corner on the sender's side (top-right for me, top-left for them).
            maxWidth: bubbleMaxW,
            borderRadius: 8,
            // Tail corner only on the first bubble of a run.
            borderTopRightRadius: (isMyMessage && !continuesSideRun) ? 3 : 8,
            borderTopLeftRadius: (!isMyMessage && !continuesSideRun) ? 3 : 8,
            backgroundColor: isDeletedMessage
              ? theme.colors.bubbleDeleted
              : (isMyMessage ? sentBubbleBg : theme.colors.bubbleReceived),
            paddingVertical: (isMediaMessage && !msg.replyToMessageId) ? 3 : 6,
            paddingHorizontal: (isMediaMessage && !msg.replyToMessageId) ? 3 : 9,
            // Hairline on RECEIVED bubbles in light mode. The wallpaper no
            // longer paints its own beige ground (it is transparent so the
            // screen uses theme.colors.background), and in light mode that
            // background and bubbleReceived are both #ffffff — a white bubble
            // on white, held apart by a 0.08-opacity shadow alone, loses its
            // edge. The hairline restores it without darkening the bubble.
            borderWidth: isHighlighted
              ? 2
              : ((!isDarkMode && !isDeletedMessage) ? StyleSheet.hairlineWidth : 0),
            // Light mode: hairline on EVERY bubble (the pale-teal sent bubble is
            // only 1.06:1 against the warm wallpaper without an edge).
            borderColor: isHighlighted ? theme.colors.replyHighlight : (isMyMessage ? 'rgba(0,0,0,0.12)' : theme.colors.border),
            shadowColor: theme.colors.shadow,
            shadowOffset: { width: 0, height: 1 },
            shadowOpacity: isDarkMode ? 0.2 : 0.08,
            shadowRadius: 1,
            elevation: 1,
          }}>
            
            {/* Sender name — only on the first message of a consecutive run */}
            {showSenderName && (
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={1.5}
                style={{
                  fontSize: 13,
                  color: senderNameColorFor(msg.senderId, isDarkMode),
                  fontFamily: "Roboto-SemiBold",
                  marginBottom: 2,
                  paddingRight: 8,
                }}>
                {/* Saved contact → device contact name. Not saved → phone
                    number (3rd arg). Backend/profile name is only the final
                    fallback when no number is known. */}
                {senderLabel}
              </Text>
            )}

            {/* WhatsApp "~push name": an unsaved group member is identified by
                their NUMBER above, with the name they set on their own account
                shown here as a secondary line. Saved members show nothing. */}
            {showSenderName && senderPushName && (
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 12,
                  color: theme.colors.bubbleMeta,
                  fontFamily: 'Roboto-Regular',
                  marginBottom: 3,
                  paddingRight: 8,
                }}>
                {senderPushName}
              </Text>
            )}

            {/* Scheduled message label — same UI before and after delivery, both sender and receiver */}
            {!isDeletedMessage && msg.status !== 'cancelled' && (msg.scheduleTimeLabel || msg.payload?.scheduleTimeLabel || msg.wasScheduled || msg.payload?.wasScheduled || ((msg.status === 'scheduled' || msg.status === 'processing') && msg.isScheduled)) && (
              <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 3, paddingTop: 1 }}>
                <Ionicons name="time-outline" size={13} color={isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta} style={{ marginRight: 4 }} />
                <Text style={{
                  fontFamily: 'Roboto-Regular', fontSize: 12, fontStyle: 'italic',
                  color: isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta,
                }}>
                  {msg.scheduleTimeLabel || msg.payload?.scheduleTimeLabel
                    ? `Scheduled ${msg.scheduleTimeLabel || msg.payload?.scheduleTimeLabel}`
                    : 'Scheduled message'}
                </Text>
              </View>
            )}

            {/* Cancelled message label */}
            {!isDeletedMessage && msg.status === 'cancelled' && (
              <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 3, paddingTop: 1 }}>
                <Ionicons name="close-circle" size={14} color={isMyMessage ? tickColors.failed : theme.colors.dangerText} style={{ marginRight: 4 }} />
                <Text maxFontSizeMultiplier={1.2} style={{
                  fontFamily: 'Roboto-Regular', fontSize: 12, fontStyle: 'italic', color: isMyMessage ? tickColors.failed : theme.colors.dangerText,
                }}>Cancelled</Text>
              </View>
            )}

            {/* Forwarded label — WhatsApp style */}
            {!isDeletedMessage && (msg.isForwarded || msg.forwardedFrom || msg.forwarded || msg.payload?.isForwarded || msg.payload?.forwarded) && (
              <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 3, paddingTop: 1 }}>
                <Ionicons
                  name="arrow-redo"
                  size={14}
                  color={isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta}
                  style={{ marginRight: 4 }}
                />
                <Text style={{
                  fontFamily: 'Roboto-Regular',
                  fontSize: 12,
                  fontStyle: 'italic',
                  color: isMyMessage ? sentBubbleMeta : theme.colors.bubbleMeta,
                }}>Forwarded</Text>
              </View>
            )}

            {/* Status reply / share preview — tap opens the StatusViewer */}
            {msg.statusRef && msg.statusPreview && !isDeletedMessage && (() => {
              const sp = msg.statusPreview;
              // Resolve the owner label: saved contact name → phone number →
              // server-side name. Own status keeps its server name (it's you).
              const isOwnStatus = sp.ownerId && currentUserId
                && String(sp.ownerId) === String(currentUserId);
              // Own status → show "Your status". Otherwise resolve the owner's
              // display name (saved contact → phone → server name).
              const resolvedOwnerName = isOwnStatus
                ? sp.ownerName
                : resolveContactName(
                    sp.ownerId,
                    sp.ownerName,
                    sp.ownerPhone || sp.phone
                  );
              const resolvedPreview = resolvedOwnerName === sp.ownerName
                ? sp
                : { ...sp, ownerName: resolvedOwnerName };
              return (
                <StatusReplyPreview
                  statusRef={msg.statusRef}
                  statusPreview={resolvedPreview}
                  isMyMessage={isMyMessage}
                  isOwnStatus={isOwnStatus}
                  chatColor={chatColor}
                  theme={theme}
                  isDarkMode={isDarkMode}
                  onPress={handleOpenStatusFromChat}
                />
              );
            })()}

            {/* Reply quote bubble — resolve missing data from messages array at render time */}
            {msg.replyToMessageId && !isDeletedMessage && (() => {
              let replyText = msg.replyPreviewText;
              let replyType = msg.replyPreviewType;
              let replySName = msg.replySenderName;
              let replySId = msg.replySenderId;
              let replyThumb = null;

              // Always try to resolve a thumbnail for image/video quotes from the
              // original message (preview data alone doesn't carry the URL).
              // Match EVERY id form the app stores — replies created on other
              // devices carry the server uuid, local ones the temp/client id.
              const quotedOriginal = (messagesRef.current || []).find(m =>
                sameId(m.serverMessageId, msg.replyToMessageId) ||
                sameId(m.id, msg.replyToMessageId) ||
                sameId(m.tempId, msg.replyToMessageId) ||
                sameId(m.clientMessageId, msg.replyToMessageId) ||
                sameId(m.messageId, msg.replyToMessageId)
              );
              if (quotedOriginal && !quotedOriginal.isDeleted) {
                const qType = quotedOriginal.type || quotedOriginal.mediaType;
                if (!replyType || replyType === 'text') replyType = qType || replyType;
                // Album quotes: first item's poster represents the album.
                const firstItem = Array.isArray(quotedOriginal.mediaItems) && quotedOriginal.mediaItems.length
                  ? quotedOriginal.mediaItems[0]
                  : null;
                const candidates = firstItem
                  ? [firstItem.mediaThumbnailUrl, firstItem.localUri, firstItem.mediaUrl]
                  : [quotedOriginal.mediaThumbnailUrl, quotedOriginal.previewUrl, quotedOriginal.mediaUrl];
                // Never use a video FILE as the quote thumb — <Image> paints it black.
                replyThumb = candidates.find((u) => u && !isLikelyVideoFileUrl(u))
                  // Videos without a baked poster: the primed thumbnail cache
                  // (mediaResolve fallback) usually has one by now.
                  || thumbnailCacheRef.current[getResolvedMediaId(quotedOriginal)]
                  || null;
              }
              // Persisted snapshot (message carries its own poster URL) — works
              // even when the quoted original isn't in the loaded window.
              if (!replyThumb && msg.replyPreviewThumbnail) {
                replyThumb = msg.replyPreviewThumbnail;
              }

              // If reply preview data is missing, look up the original message
              if (!replyText || !replySName) {
                const originalMsg = quotedOriginal;
                if (originalMsg) {
                  if (!replyText) {
                    replyText = originalMsg.isDeleted ? 'This message was deleted' : (originalMsg.text || originalMsg.content || null);
                    replyType = replyType || originalMsg.type || 'text';
                  }
                  if (!replySId) replySId = originalMsg.senderId;
                  if (!replySName) {
                    replySName = originalMsg.senderName
                      || groupMembersMap?.[originalMsg.senderId]?.fullName
                      || (sameId(originalMsg.senderId, currentUserId) ? 'You' : null);
                  }
                }
                // Final fallback: resolve sender name from group members using replySenderId
                if (!replySName && replySId) {
                  replySName = groupMembersMap?.[replySId]?.fullName
                    || (sameId(replySId, currentUserId) ? 'You' : null);
                }
              }

              // Keep the quoted-sender label consistent with the bubble label:
              // saved contact name → phone number → backend name. Leave "You"
              // (own messages) untouched.
              if (replySId && !sameId(replySId, currentUserId)) {
                replySName = resolveContactName(
                  replySId,
                  replySName || groupMembersMap?.[replySId]?.fullName || 'Member',
                  groupMembersMap?.[replySId]?.mobileNumber
                );
              }

              return (
                <ReplyBubble
                  replyToMessageId={msg.replyToMessageId}
                  replyPreviewText={replyText}
                  replyPreviewType={replyType}
                  replySenderName={replySName}
                  replySenderId={replySId}
                  replyThumbnailUrl={replyThumb ? toSecureMediaUri(replyThumb) : null}
                  currentUserId={currentUserId}
                  isMyMessage={isMyMessage}
                  chatColor={chatColor}
                  theme={theme}
                  isDarkMode={isDarkMode}
                  onPress={(originalMsgId) => navigateToReplyParent(originalMsgId)}
                />
              );
            })()}

            {/* TEXT MESSAGES — text flows, time/ticks tuck into the bottom-right
                (WhatsApp). Short text → meta sits inline; long/multi-line text →
                meta drops to the bottom-right corner. */}
            {msg.type === "text" && !isDeletedMessage && (() => {
              // WhatsApp-style link preview: if the text carries a web link, show
              // a preview card ABOVE the text (inside the same bubble). The card
              // fetches its own metadata and renders only once resolved.
              const linkHref = getFirstLinkHref(msg.text);
              // This body is still being translated — draw the loader in its
              // place rather than the sender's sentence, which would only be
              // replaced a tick later. See the translatingKeys memo.
              const isTranslating = translatingKeys.has(messageKey);
              return (
                <View>
                  {!!linkHref && (
                    <LinkPreviewCard
                      url={linkHref}
                      isMyMessage={isMyMessage}
                      theme={theme}
                      isDarkMode={isDarkMode}
                      onOpen={handleOpenLink}
                    />
                  )}
                  {/* Non-wrapping row: the text shrinks (wraps internally) so the
                      meta always keeps its intrinsic width and tucks onto the
                      bottom-right of the last line. A wrapping row + marginLeft
                      'auto' meta mislaid the time on short outgoing bubbles
                      (time+ticks is wide), overlapping the text. */}
                  <View style={{ flexDirection: 'row', alignItems: 'flex-end' }}>
                    <View style={{ flexShrink: 1 }}>
                      {isTranslating ? (
                        <TranslatingBubble
                          text={msg.text}
                          isMyMessage={isMyMessage}
                          isDarkMode={isDarkMode}
                          theme={theme}
                        />
                      ) : (
                        renderRichMessageText(msg, isMyMessage, messageKey, translationFor(msg, messageKey))
                      )}
                    </View>
                    {renderMessageMeta(msg, isMyMessage, { inline: true })}
                  </View>
                </View>
              );
            })()}
            
            {/* DELETED MESSAGES */}
            {isDeletedMessage && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                <Ionicons name="ban-outline" size={14} color={theme.colors.placeHolderTextColor} />
                <Text style={{
                  fontSize: 13,
                  color: theme.colors.placeHolderTextColor,
                  fontFamily: "Roboto-Regular",
                  fontStyle: 'italic',
                }}>
                  {deletedText}
                </Text>
              </View>
            )}
  
            {/* ALBUM (multiple media in one bubble) */}
            {isAlbum && (
              <>
                <AlbumMessage
                  message={msg}
                  isMine={isMyMessage}
                  onLongPressItem={() => openMessageActionsFor(msg)}
                  uploadPaused={isUploadPausedFor(msg)}
                  uploadCancelled={isMyMessage && msg.status === 'cancelled'}
                  onPauseUpload={() => pauseMediaUpload(msg)}
                  onResumeUpload={() => resumeMediaUpload(msg)}
                  onCancelUpload={() => cancelMediaUpload(msg)}
                  onRetryUpload={() => resendMessage(msg)}
                  onPressItem={async (item, index) => {
                    if (item?.uploadStatus === 'uploading' || item?.uploadStatus === 'pending') return;
                    const uri = item?.localUri || item?.mediaUrl || item?.mediaThumbnailUrl;
                    if (!uri) return;
                    // Received albums never write the downloaded path back into
                    // mediaItems — only the tile knows it. Look every item up in
                    // the download records so swiped-to pages open the LOCAL
                    // file instead of a stored link that expires after ~1h.
                    let downloadedById = {};
                    try { downloadedById = (await localStorageService.getAllMediaCache()) || {}; } catch { /* remote fallback */ }
                    const albumItemsWithLocal = await Promise.all((msg.mediaItems || []).map(async (it, i) => {
                      if (i === index && item?.localUri) return { ...it, localUri: item.localUri };
                      if (it?.localUri) return it;
                      const rawId = it?.mediaId;
                      const mid = rawId && typeof rawId === 'object' ? String(rawId.$oid || rawId._id || rawId.id || '') : String(rawId || '');
                      const stored = mid ? downloadedById[mid]?.localPath : null;
                      if (!stored) return it;
                      let live = null;
                      try { live = await localStorageService.resolveExistingPath(stored); } catch { /* */ }
                      return live ? { ...it, localUri: live } : it;
                    }));
                    // Build swipeable pages from EVERY visual album item (the
                    // viewer pages left/right through the whole album).
                    const pages = albumItemsWithLocal
                      .map((it, i) => ({
                        uri: it?.localUri || it?.mediaUrl || null,
                        type: it?.fileCategory === 'video' ? 'video' : 'image',
                        item: it,
                        srcIndex: i,
                        visual: it?.fileCategory === 'image' || it?.fileCategory === 'video',
                      }))
                      .filter((p) => p.visual && p.uri);
                    const startIdx = Math.max(0, pages.findIndex((p) => p.srcIndex === index));
                    openMediaViewer(
                      { ...msg, mediaUrl: item.mediaUrl || uri, mediaThumbnailUrl: item.mediaThumbnailUrl, localUri: item.localUri || null, mediaMeta: item.mediaMeta },
                      uri,
                      item.fileCategory === 'video' ? 'video' : 'image',
                      { items: pages, index: startIdx }
                    );
                  }}
                />
                {/* Album caption — same file-name filter as the single-media
                    caption below, so a bulk send whose text is a file name
                    renders as plain media. */}
                {Boolean(msg.text) && !isFileNameCaption(msg.text, msg?.mediaMeta) && (
                  <Text maxFontSizeMultiplier={1.5} style={{
                    fontSize: 15,
                    lineHeight: 22,
                    color: isMyMessage ? sentBubbleText : theme.colors.bubbleReceivedText,
                    fontFamily: 'Roboto-Regular',
                    marginTop: 5,
                    paddingHorizontal: 4,
                    maxWidth: 220,
                  }}>
                    {msg.text}
                  </Text>
                )}
              </>
            )}

            {/* MEDIA MESSAGES */}
            {isViewOnce && renderViewOnceMessage(msg, isMyMessage, progress)}
            {!isDeletedMessage && isImage && renderImageMessage(msg, isMyMessage, progress, messageKey, downloadState)}
            {!isDeletedMessage && isVideo && renderVideoMessage(msg, isMyMessage, progress, messageKey, downloadState)}
            {/* Caption under a single image/video (album captions render in the
                album branch) — e.g. broadcast-channel media with text. Skip when
                the "caption" is just the upload's file name: comparing it to
                mediaMeta.fileName alone was not enough, because the name arrives
                as the message text from the server (and from older builds) on
                rows whose mediaMeta carries a different/absent name — which is
                why photos showed "Screenshot_20260910-101828.jpg" under them.
                utils/mediaCaption holds the one rule, shared with the chat list. */}
            {!isDeletedMessage && (isImage || isVideo) && Boolean(msg.text) && !isFileNameCaption(msg.text, msg?.mediaMeta) && (
              <Text maxFontSizeMultiplier={1.5} style={{
                fontSize: 15,
                lineHeight: 22,
                color: isMyMessage ? sentBubbleText : theme.colors.bubbleReceivedText,
                fontFamily: 'Roboto-Regular',
                marginTop: 5,
                paddingHorizontal: 4,
                maxWidth: 220,
              }}>
                {msg.text}
              </Text>
            )}
            {!isDeletedMessage && isAudio && renderAudioMessage(msg, isMyMessage, progress, downloadState)}
            {!isDeletedMessage && isFile && renderFileMessage(msg, isMyMessage, progress, downloadState)}
            {!isDeletedMessage && isLocation && renderLocationMessage(msg, isMyMessage)}
            {!isDeletedMessage && isContact && renderContactMessage(msg, isMyMessage)}
  
            {/* Message Status and Timestamp — bottom meta row for non-text,
                non-overlay bubbles (file, album, deleted). Text uses the inline
                footer above; image/video/audio/location/contact show the time on
                the media overlay. */}
            {!showInlineMeta && !inlineMediaTime && (
              renderMessageMeta(msg, isMyMessage && !isDeletedMessage, { inline: false })
            )}

          </View>

          {/* The quick-reaction pill now rides ABOVE the long-press action card
              inside MenuPopover (rendered once at the screen root), so it is
              anchored to the pressed bubble instead of living in every row. */}

          {/* WhatsApp-style reaction pill — overlaps bottom edge of bubble */}
          {!isDeletedMessage && !isBusiness && (
            <ReactionBar
              reactions={msg?.reactions}
              currentUserId={currentUserId}
              isMyMessage={isMyMessage}
              isDarkMode={isDarkMode}
              themeColor={theme.colors.themeColor}
              scaleAnims={reactionScaleAnims}
              onToggleReaction={(emoji) => toggleReaction(messageKey, emoji)}
              onShowDetail={(emoji) => {
                setReactionDetailModal({ visible: true, reactions: msg.reactions, selectedEmoji: emoji, messageId: messageKey });
              }}
            />
          )}
          </View>
        </Pressable>
        </SwipeReplyRow>
        {dateBadgeKey && renderDateBadge(dateBadgeKey)}
      </React.Fragment>
    );
  };
  const bodyImplRef = useRef(renderChatsItemBodyImpl);
  bodyImplRef.current = renderChatsItemBodyImpl;
  const renderChatsItemBody = useCallback((args) => bodyImplRef.current(args), []);

  // Row invalidation token: changes exactly when anything the body reads CHANGES
  // DISCRETELY (selection, theme, search, handlers, translations …) — the old
  // dependency list minus the five high-frequency maps below, which are
  // reduced to a per-row signature (liveSig) so a tick only touches its own row.
  const rowCtx = useMemo(() => ({}), [selectedMessage, currentUserId, chatColor, theme, isDarkMode, chatData, isBusiness, isSearching, searchResults, currentSearchIndex, expandedRichMessages, downloadedMedia, failedLocalMedia, viewOnceLocalStatus, toggleReaction, removeReaction, handleDeleteSelected, startEditMessage, startReply, groupMembersMap, handleToggleSelectMessages, clearSelectedMessages, replyHighlightId, language, messageTranslations, translationFor, translatingKeys, goneMedia, thumbnailCacheVersion, winW]);


  // FlatList extraData for media rows. Its identity changes only when one of
  // the download/upload/failed maps changes, which is exactly when a mounted
  // media cell must re-render (e.g. a finished download replacing the blurred
  // placeholder with the local file:// image). It also carries
  // messageTranslations + language: a translation landing must re-render the
  // whole row, otherwise the bubble keeps painting the original text — and
  // translatingKeys, so a bubble picks up (and later drops) its translating
  // loader without waiting to be recycled.
  //
  // currentUserId rides along for the same reason. Which SIDE a bubble sits on
  // is `senderId === me`, and on a cold start `me` resolves from disk after the
  // seeded bubbles have already painted. Without it here those mounted cells
  // keep their first verdict — every row stuck on the received side — until
  // something unrelated recycles them.
  // goneMedia / thumbnailCacheVersion: a file deleted in the gallery/Photos
  // must blur its bubble the moment it's detected (app back in front), not
  // only after leaving and re-entering the chat — and the healed server
  // thumbnail behind that blur must paint as soon as it arrives.
  const mediaRenderExtra = useMemo(
    () => ({ downloadedMedia, mediaDownloadStates, downloadProgress, uploadProgress, failedLocalMedia, viewOnceLocalStatus, messageTranslations, language, translatingKeys, currentUserId, goneMedia, thumbnailCacheVersion }),
    [downloadedMedia, mediaDownloadStates, downloadProgress, uploadProgress, failedLocalMedia, viewOnceLocalStatus, messageTranslations, language, translatingKeys, currentUserId, goneMedia, thumbnailCacheVersion]
  );

  // The list cell renderer. VirtualizedList (RN 0.81 / React 19) hands every
  // cell a fresh inline `ref`, so its PureComponent cells re-render on EVERY
  // list render and call renderItem for every mounted row — one sent message
  // cost ~630 full row renders (8 screen renders × ~78 rows, measured on
  // device) and froze the JS thread for 350–660ms. MessageRow memoizes the
  // expensive body per row: it re-renders only when THIS row's inputs change —
  // its message, position, the neighbour its grouping depends on, its measured
  // line count, the media/translation state (extra) or the body itself.
  // `extra` for MessageRow = the discrete inputs only (mediaRenderExtra minus the
  // per-tick progress / download-state maps, which ride in each row's liveSig).
  const rowExtra = useMemo(
    () => ({ downloadedMedia, failedLocalMedia, viewOnceLocalStatus, messageTranslations, language, translatingKeys, currentUserId, goneMedia, thumbnailCacheVersion }),
    [downloadedMedia, failedLocalMedia, viewOnceLocalStatus, messageTranslations, language, translatingKeys, currentUserId, goneMedia, thumbnailCacheVersion]
  );

  // The high-frequency state ONE row reads, as a primitive string: its download
  // progress / state, its upload progress, and — only for the voice note that is
  // playing — the playback position. Everything else is false/empty, so a tick
  // for message A leaves message B's signature (and memo) untouched.
  const rowLiveSig = (msg) => {
    const st = resolveMediaState(msg) || {};
    const msgKey = msg?.serverMessageId || msg?.id || msg?.tempId;
    // Only WHICH note plays is row input; its ticking position re-renders the
    // bubble alone through VoiceNoteLive.
    const audio = playingAudioId && playingAudioId === msgKey ? 'playing' : '';
    // The upload's paused flag too: without it the memoized row never re-rendered
    // on ⏸ — the ring kept its pause bars (no ▶), so a second tap paused again
    // instead of resuming.
    const upPaused = isUploadPausedFor(msg) ? 'P' : '';
    return `${resolveMediaProgress(msg)}|${resolveUploadProgress(msg)}|${upPaused}|${st.status || ''}|${st.progress || 0}|${st.localPath || ''}|${st.error || ''}|${audio}`;
  };

  const renderChatsItem = useCallback(({ item, index }) => {
    const list = messagesRef.current || [];
    return (
      <MessageRow
        renderBody={renderChatsItemBody}
        msg={item}
        index={index}
        older={index < list.length - 1 ? list[index + 1] : null}
        extra={rowExtra}
        ctx={rowCtx}
        live={rowLiveSig(item)}
        lineCount={richMessageLineCounts[getMessageKey(item)] || 0}
      />
    );
  }, [renderChatsItemBody, rowExtra, rowCtx, richMessageLineCounts, downloadProgress, uploadProgress, pausedUploads, mediaDownloadStates, playingAudioId]);

  // Typing indicator
  const renderTypingIndicator = () => {
    if (!isPeerTyping) return null;
    return (
      <View style={{ alignItems: "flex-start", paddingVertical: 4, paddingHorizontal: 12 }}>
        <View style={{ 
          borderRadius: 16, 
          flexDirection: 'row', 
          alignItems: "center", 
          gap: 4, 
          backgroundColor: theme.colors.cardBackground,
          borderBottomLeftRadius: 4, 
          paddingVertical: 8, 
          paddingHorizontal: 12,
          shadowColor: theme.colors.shadow,
          shadowOffset: { width: 0, height: 1 },
          shadowOpacity: 0.05,
          shadowRadius: 1,
          elevation: 1,
        }}>
          <View style={{ flexDirection: 'row', gap: 3 }}>
            {[0, 1, 2].map((i) => (
              <Animated.View
                key={i}
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: theme.colors.themeColor,
                  opacity: 0.6,
                }}
              />
            ))}
          </View>
          <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 12, color: theme.colors.systemText, fontFamily: "Roboto-Medium", fontStyle: 'italic', marginLeft: 4 }}>
            typing...
          </Text>
        </View>
      </View>
    );
  };

  const renderFooter = () => {
    // Inverted list → footer renders at the visual TOP. Show the spinner only
    // while an older-history page is being fetched over the NETWORK
    // (isBackfilling); local SQLite paging is instant and shows nothing.
    if (isBackfilling) {
      return (
        <View style={{ paddingVertical: 20, alignItems: "center" }}>
          <ActivityIndicator size="small" color={theme.colors.themeColor} />
          <Text maxFontSizeMultiplier={1.2} style={{ marginTop: 8, fontSize: 12, color: theme.colors.systemText }}>
            Loading older messages...
          </Text>
        </View>
      );
    }
    if (!hasMoreMessages && !isSearching) {
      const isGrpFooter = chatData?.isGroup || chatData?.chatType === 'group';
      const creatorId = chatData?.group?.createdBy || chatData?.group?.ownerId;
      const creatorName = creatorId
        ? (groupMembersMap?.[String(creatorId)]?.fullName || 'someone')
        : '';
      const groupCreatedDate = chatData?.group?.createdAt
        ? new Date(chatData.group.createdAt).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })
        : '';

      return (
        <View style={{ paddingVertical: 16, alignItems: "center", paddingHorizontal: 30 }}>
          {isGrpFooter ? (
            <View style={{ alignItems: 'center', gap: 6 }}>
              <View style={{ backgroundColor: theme.colors.systemBg, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10 }}>
                <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 12.5, lineHeight: 18, color: theme.colors.systemText, fontFamily: 'Roboto-Regular', textAlign: 'center' }}>
                  {creatorName
                    ? `${creatorName} created group "${chatData?.chatName || chatData?.groupName || 'this group'}"`
                    : `Group "${chatData?.chatName || chatData?.groupName || ''}" created`}
                  {groupCreatedDate ? ` on ${groupCreatedDate}` : ''}
                </Text>
              </View>
              <View style={{ backgroundColor: theme.colors.systemBg, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10 }}>
                <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 12, lineHeight: 17, color: theme.colors.systemText, fontFamily: 'Roboto-Regular', textAlign: 'center' }}>
                  Messages and calls are encrypted in transit between your phone and TalksTry.
                </Text>
              </View>
            </View>
          ) : (
            <View style={{ backgroundColor: theme.colors.systemBg, paddingHorizontal: 20, paddingVertical: 6, borderRadius: 20 }}>
              <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 12, color: theme.colors.systemText }}>
                Beginning of conversation
              </Text>
            </View>
          )}
        </View>
      );
    }
    return null;
  };

  // NOTE: first-paint loading UI (skeleton / error / blank) is rendered INSIDE
  // the messages region of the main layout (below) — NOT as a full-screen early
  // return — so the header, input bar and footer stay visible while messages
  // load. See the "Messages List" block.

  const isBroadcastChat = Boolean(chatData?.chatType === 'broadcast' || chatData?.isBroadcast);
  // Self chat ("Message yourself"): there is no "everyone" to clear a chat for —
  // both sides of the thread are this account — so that action is not offered.
  const isSelfChatOpen = isSelfChatId(chatData?.chatId || chatData?._id || route?.params?.chatId);

  // Popover surfaces (3-dot dropdown + its confirm sheets). Dark mode paints a
  // deeper near-black than the generic `cardBackground` so the card reads as a
  // lit panel above the conversation instead of a grey slab; light mode stays
  // white and separates with a hairline + shadow instead.
  const menuSurface = theme.colors.menuSurface;
  const menuBorder = isDarkMode ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)';
  if (!chatData || (!chatData.peerUser && !chatData.isGroup && !isBroadcastChat)) {
    return (
      <View style={{ 
        flex: 1, 
        backgroundColor: theme.colors.background, 
        justifyContent: "center", 
        alignItems: "center", 
        padding: 20 
      }}>
        <FontAwesome6 name="exclamation-triangle" size={50} color={theme.colors.themeColor} />
        <Text style={{ marginTop: 16, fontSize: 14, color: theme.colors.primaryTextColor, textAlign: "center", fontFamily: "Roboto-Regular" }}>
          Unable to load chat. User information is missing.
        </Text>
        <TouchableOpacity 
          onPress={() => navigation.goBack()} 
          style={{ marginTop: 24, paddingHorizontal: 32, paddingVertical: 12, backgroundColor: theme.colors.themeColor, borderRadius: 24 }} >
          <Text style={{ color: '#FFFFFF', fontFamily: "Roboto-Medium" }}>
            Go Back
          </Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ─── GROUP MESSAGING PERMISSION ───
  const groupSettings = chatData?.group?.settings || {};
  const adminsOnlyMessaging = Boolean(groupSettings?.adminsOnlyMessaging);
  const myGroupRole = chatData?.myRole || chatData?.group?.myRole || 'member';
  const isGroupAdmin = myGroupRole === 'owner' || myGroupRole === 'admin';
  // Members can't send if adminsOnlyMessaging is on; also check per-member canSendMessage flag
  const myMemberRecord = (chatData?.members || []).find((m) => {
    const uid = typeof m.userId === 'object' ? m.userId?._id : m.userId;
    return uid && String(uid) === String(currentUserId);
  });
  const memberCanSend = myMemberRecord?.canSendMessage !== false;
  const messagingDisabled = isGroupChat && ((adminsOnlyMessaging && !isGroupAdmin) || !memberCanSend);

  // Other members to ring for a group call (everyone except me). Resolves
  // name/avatar from the populated member record or the groupMembersMap.
  // NOTE: a plain computation (not useMemo) — this lives after the component's
  // early returns above, so a hook here would break the rules-of-hooks order.
  const groupCallPeers = (() => {
    if (!isGroupChat) return [];
    const out = [];
    const seen = new Set();
    (chatData?.members || []).forEach((m) => {
      const u = (m && typeof m.userId === 'object' && m.userId !== null) ? m.userId : {};
      const id = u._id || (typeof m?.userId === 'string' ? m.userId : null) || m?._id || m?.id;
      if (!id) return;
      const sid = String(id);
      if (sid === String(currentUserId) || seen.has(sid)) return;
      seen.add(sid);
      const info = groupMembersMap?.[sid] || {};
      const img = u.profileImage || info.profileImage || null;
      const memberMobile = u.mobileNumber || info.mobileNumber
        || (u.mobile?.number ? `${u.mobile.code || ''}${u.mobile.number}` : null);
      out.push({
        id: sid,
        name: resolveContactName(sid, u.fullName || info.fullName || m?.name || 'Member', memberMobile),
        pushName: u.fullName || info.fullName || m?.name || null,
        mobile: memberMobile,
        avatar: img ? toSecureMediaUri(img) : null,
      });
    });
    // MERGE, never fall back. `chatData.members` and `groupMembersMap` are two
    // partial views of the same roster: a chat opened from the chat LIST often
    // carries no members on chatData, and chatData can also carry a SUBSET whose
    // other entries have no populated userId. This used to be gated on
    // `!out.length`, so a chatData list that resolved even ONE member skipped
    // groupMembersMap entirely — and a 6-person group dialled as a 1:1 call
    // ("call went only to @ahmed"), because startCall decides isGroup from
    // peers.length > 1. Taking the union of both sources is what makes the
    // dialled roster the full group.
    if (groupMembersMap && typeof groupMembersMap === 'object') {
      Object.keys(groupMembersMap).forEach((sid) => {
        if (sid === String(currentUserId) || seen.has(sid)) return;
        seen.add(sid);
        const info = groupMembersMap[sid] || {};
        out.push({
          id: sid,
          name: resolveContactName(sid, info.fullName || 'Member', info.mobileNumber),
          pushName: info.fullName || null,
          mobile: info.mobileNumber || null,
          avatar: info.profileImage ? toSecureMediaUri(info.profileImage) : null,
        });
      });
    }
    return out;
  })();
  // Plain assignment (not a hook) — safe this far down the component.
  groupCallPeersRef.current = groupCallPeers;
  const messagingDisabledText = !memberCanSend
    ? 'You are restricted from sending messages'
    : 'Only admins can send messages';

  // Contact-block: when *I* blocked this 1-1 peer, WhatsApp hides the composer
  // and shows an inline "You blocked this contact / Tap to unblock" bar. (A peer
  // who blocked ME is not revealed — those sends just fail server-side.)
  const contactBlockedHide = !isGroupChat && iBlockedPeer;
  const handleUnblockFromChat = () => {
    if (!chatPeerId) return;
    blockDispatch(unblockUser(String(chatPeerId)));
  };

  // ─── LONG-PRESS MENU: what a single message can actually do ───
  // One vocabulary for BOTH surfaces — this popover and the selection-mode
  // header toolbar — so they can never drift apart.
  const editPolicyChat = useMemo(
    () => ({ chatType: chatData?.chatType, isBroadcast: isBroadcastChat }),
    [chatData?.chatType, isBroadcastChat],
  );
  const messageActionCaps = useCallback((msg) => {
    if (!msg) return null;
    const isOwn = isOutgoingMessage(msg, currentUserId);
    const deletedFor = msg.deletedFor;
    const deletedForMe = Array.isArray(deletedFor)
      ? deletedFor.some((id) => sameId(id, currentUserId))
      : (typeof deletedFor === 'string'
        ? (deletedFor.toLowerCase() === 'everyone' || sameId(deletedFor, currentUserId))
        : false);
    const isDeleted = Boolean(msg.isDeleted) || deletedForMe;
    const isViewOnce = Boolean(msg.isViewOnce || msg.payload?.isViewOnce);
    // Canonical server id. Rows rehydrated from SQLite / history sync (common
    // in GROUP chats) carry it in `id`/`messageId` with `serverMessageId`
    // unset, so all three are tried before an action is hidden.
    const serverActionId = [msg.serverMessageId, msg.messageId, msg.id]
      .map((v) => (v == null ? '' : String(v)))
      .find((v) => v && !v.startsWith('temp_')) || null;
    const status = String(msg.status || '').toLowerCase();
    const isScheduled = status === 'scheduled' || status === 'processing';
    const isTextish = msg.type === 'text' || msg.type === undefined;
    if (isBusiness) {
      // Read-only business chat: Copy, Report and Delete-for-me only.
      return {
        isOwn,
        isDeleted,
        serverActionId,
        canReply: false,
        canForward: false,
        canCopy: !isDeleted && !isViewOnce && Boolean(msg.text && String(msg.text).trim().length > 0),
        canEdit: false,
        canInfo: false,
        canReport: !isOwn && !isDeleted,
        canCancelSchedule: false,
        canReact: false,
        canSelect: false,
      };
    }
    return {
      isOwn,
      isDeleted,
      serverActionId,
      canSelect: true,
      canReply: !isDeleted && !isScheduled,
      canForward: !isDeleted && !isViewOnce && Boolean(serverActionId),
      canCopy: !isDeleted && !isViewOnce && Boolean(msg.text && String(msg.text).trim().length > 0),
      // Derived from the stored row every time (no separate state): read/seen,
      // broadcast chats, unsettled rows and the 15-min hint all hide Edit.
      canEdit: isOwn && !isDeleted && canEditMessage(
        { ...msg, serverMessageId: serverActionId || undefined },
        { chat: editPolicyChat, myUserId: currentUserId, isOwn },
      ),
      // Nothing to report for a message that has not been sent yet.
      canInfo: isOwn && !isDeleted && !isScheduled && Boolean(serverActionId),
      canReport: !isOwn && !isDeleted,
      // Past its time the server has delivered (or is delivering) it and
      // refuses the cancel (INVALID_STATUS).
      canCancelSchedule: isScheduled && isOwn && !(Date.parse(msg?.scheduleTime || msg?.payload?.scheduleTime || '') <= Date.now()),
      canReact: !isDeleted && !isScheduled,
    };
  }, [currentUserId, editPolicyChat, isBusiness]);

  // The menu keeps the row it was opened on, but its caps follow the LIVE row:
  // a read receipt that lands while the menu is open removes Edit (E-A-02).
  const menuLiveMsg = useMemo(() => {
    const m = menuFor?.msg;
    if (!m) return null;
    const ids = [m.serverMessageId, m.id, m.messageId, m.tempId].filter(Boolean);
    return messages.find((x) => ids.some((i) => sameId(x.serverMessageId, i) || sameId(x.id, i) || sameId(x.tempId, i))) || m;
  }, [menuFor, messages]);
  const menuCaps = useMemo(() => messageActionCaps(menuLiveMsg), [menuLiveMsg, messageActionCaps]);

  // Only the rows this app actually implements, filtered down to the ones that
  // make sense for THIS message. Reply / Forward / Copy lead (≈90% of taps),
  // destructive rows come last.
  const menuActions = useMemo(() => {
    if (!menuFor || !menuCaps) return [];
    const msg = menuFor.msg;
    const key = menuFor.key;
    const caps = menuCaps;
    const rows = [];

    if (caps.canReply) {
      rows.push({
        id: 'reply',
        label: 'Reply',
        icon: 'arrow-undo-outline',
        onPress: () => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          clearSelectedMessages();
          startReply(msg);
        },
      });
    }

    if (caps.canForward) {
      rows.push({
        id: 'forward',
        label: 'Forward',
        icon: 'arrow-redo-outline',
        onPress: () => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          clearSelectedMessages();
          navigation.navigate('ForwardMessage', {
            messageIds: [caps.serverActionId],
            messages: [msg],
          });
        },
      });
    }

    if (caps.canCopy) {
      rows.push({
        id: 'copy',
        label: 'Copy',
        icon: 'copy-outline',
        onPress: () => {
          // Raw text only — no "edited" suffix, no timestamp; for a media
          // message this is the caption.
          const Clipboard = require('expo-clipboard');
          Clipboard.setStringAsync(msg?.text || '');
          if (Platform.OS === 'android') {
            const { ToastAndroid: T } = require('react-native');
            T.show('Copied', T.SHORT);
          }
          clearSelectedMessages();
        },
      });
    }

    if (caps.canEdit) {
      rows.push({
        id: 'edit',
        label: 'Edit',
        icon: 'create-outline',
        onPress: () => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          // Normalise the id: startEditMessage reads `serverMessageId`, which
          // history-synced rows may not carry even though they are acked.
          startEditMessage({ ...msg, serverMessageId: caps.serverActionId });
        },
      });
    }

    if (caps.canInfo) {
      rows.push({
        id: 'info',
        label: 'Message info',
        icon: 'information-circle-outline',
        onPress: () => {
          clearSelectedMessages();
          navigation.navigate('MessageInfo', {
            messageId: caps.serverActionId,
            chatId: msg.chatId || chatData?.chatId || chatData?._id,
            message: { text: msg.text, mediaUrl: msg.mediaUrl, type: msg.type },
          });
        },
      });
    }

    // The way into multi-select — the selection header then offers Forward /
    // Delete across every message the user goes on to tap.
    if (caps.canSelect) {
      rows.push({
        id: 'select',
        label: 'Select messages',
        icon: 'checkmark-circle-outline',
        onPress: () => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          if (!selectedMessage.includes(key)) handleToggleSelectMessages(key);
        },
      });
    }

    if (caps.canCancelSchedule) {
      rows.push({
        id: 'cancel-schedule',
        label: 'Cancel schedule',
        icon: 'time-outline',
        danger: true,
        onPress: () => {
          cancelScheduledMessage(caps.serverActionId || msg.id);
          clearSelectedMessages();
        },
      });
    }

    if (caps.canReport) {
      rows.push({
        id: 'report',
        label: 'Report',
        icon: 'flag-outline',
        danger: true,
        onPress: () => {
          clearSelectedMessages();
          handleReportMessage(msg);
        },
      });
    }

    // Delete is really two actions — the prompt offers "for me" / "for
    // everyone" rather than the card carrying both rows. Not on a pending
    // scheduled message: only Cancel stops the server's delivery.
    if (!caps.canCancelSchedule) rows.push({
      id: 'delete',
      label: 'Delete',
      icon: 'trash-outline',
      danger: true,
      onPress: () => {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
        clearSelectedMessages();
        promptDeleteSingleMessage(msg);
      },
    });

    return rows;
  }, [
    menuFor, menuCaps, navigation, chatData, selectedMessage,
    startReply, startEditMessage, clearSelectedMessages, handleToggleSelectMessages,
    cancelScheduledMessage, handleReportMessage, promptDeleteSingleMessage,
  ]);

  // Where the popover sits. Prefer just below the pressed row, flip above when
  // the card would run off the bottom, and clamp into the safe area either way.
  const menuAnchor = useMemo(() => {
    if (!menuFor) return null;
    const win = Dimensions.get('window');
    const screenW = win.width || SCREEN_WIDTH;
    const screenH = win.height || 800;
    const GAP = 8;
    const EDGE = 12;
    const cardH = menuCardHeight(menuActions.length);
    const pickerH = menuCaps?.canReact ? MENU_PICKER_H : 0;
    const totalH = cardH + pickerH;
    const own = !!menuFor.isMyMessage;

    // A row taller than the screen has no sane anchor — clamp the REFERENCE
    // point, not the result, so the menu still lands next to what was pressed.
    const rect = menuFor.rect || {
      x: 0, y: screenH * 0.35, width: screenW, height: 0,
    };
    const refY = Math.max(insets.top + GAP, Math.min(rect.y, screenH * 0.6));
    const refBottom = Math.min(refY + (rect.height || 0), screenH * 0.72);

    const minTop = insets.top + GAP;
    const maxTop = Math.max(minTop, screenH - insets.bottom - totalH - GAP);
    const below = refBottom + GAP;
    const preferred = (below + totalH + GAP < screenH - insets.bottom)
      ? below
      : refY - totalH - GAP;
    const top = Math.max(minTop, Math.min(preferred, maxTop));

    // Hug the pressed row's own side so the card reads as attached to it.
    const rawLeft = own
      ? (rect.x || 0) + (rect.width || screenW) - MENU_WRAP_W - EDGE
      : (rect.x || 0) + EDGE;
    const left = Math.max(GAP, Math.min(rawLeft, screenW - MENU_WRAP_W - GAP));

    return {
      top,
      left,
      // An explicit width is what makes alignItems mean anything — without it
      // the absolute box shrinks to the card and the pill can never sit flush.
      width: MENU_WRAP_W,
      alignItems: own ? 'flex-end' : 'flex-start',
    };
  }, [menuFor, menuActions.length, menuCaps, insets.top, insets.bottom]);

  return (
    // Root carries the chat ground too: the wallpaper is absolutely
    // positioned, so anything it does not cover (edges during the keyboard
    // transition) would otherwise flash the app's plain background.
    // GestureHandlerRootView is required for AttachmentSheet's pan: this screen
    // is a stack route, NOT inside the tab navigator's root, and without one the
    // pan silently never fires.
    <GestureHandlerRootView
      style={{ flex: 1, backgroundColor: theme.colors.chatBackground }}
      onLayout={(e) => setScreenHeight(e.nativeEvent.layout.height)}
    >
      <StatusBar backgroundColor={theme.colors.background} barStyle={isDarkMode ? 'light-content' : 'dark-content'} />
      {/* OUTSIDE the animated view on purpose. The wallpaper is resizeMode
          "repeat"; while it lived inside the container whose padding animates,
          Android re-tiled the whole screen every frame of every keyboard and
          sheet transition. It is a full-screen background that never moves. */}
      <ChatWallpaper isDarkMode={isDarkMode} backgroundColor={theme.colors.chatBackground} />
      <Reanimated.View style={[{ flex: 1 }, rootKeyboardStyle]}>
        
        {/* Header */}
        <ChatHeaderPresence
          user={chatData.peerUser}
          chatId={chatData.chatId || chatData?._id || route?.params?.chatId}
          isPeerTyping={isPeerTyping}
          fallbackStatusText={renderStatusText()}
          onBack={() => {
            // Selection toolbar up → back only clears the selection (WhatsApp).
            if ((selectedMessage?.length || 0) > 0 || reactionMsgId) {
              clearSelectedMessages?.();
              setReactionMsgId(null);
              return;
            }
            navigation.goBack();
          }}
          // Broadcast: tapping the header/avatar opens the channel info page.
          onPressProfile={handleOpenContactInfo}
          onPressAvatar={handleOpenContactInfo}
          getUserColor={getUserColor}
          // Render the channel via the group-like header path (name + logo, no
          // peer presence). isBroadcast lets the header suppress "last seen".
          isGroup={Boolean(chatData?.chatType === 'group' || chatData?.isGroup || isBroadcastChat)}
          isBroadcast={isBroadcastChat}
          isBusiness={isBusiness}
          isVerified={liveChannel?.isVerified ?? liveVerified ?? Boolean(chatData?.isVerified || chatData?.peerUser?.isVerified)}
          groupName={liveChannel?.chatName ?? (chatData?.chatName || chatData?.group?.name || chatData?.groupName)}
          groupAvatar={liveChannel?.chatAvatar !== undefined ? liveChannel.chatAvatar : (chatData?.chatAvatar || chatData?.group?.avatar || chatData?.groupAvatar)}
          memberCount={isBroadcastChat ? undefined : (liveMemberCount ?? (chatData?.group?.memberCount || chatData?.members?.length || chatData?.memberCount))}
          selectionCount={selectedMessage.length}
          rightActions={selectedMessage.length > 0 ? (() => {
            const selMsg = selectedMessage.length === 1
              ? messages.find(m => sameId(m.id, selectedMessage[0]) || sameId(m.serverMessageId, selectedMessage[0]) || sameId(m.tempId, selectedMessage[0]))
              : null;
            const isOwnMsg = Boolean(selMsg) && isOutgoingMessage(selMsg, currentUserId);
            // Canonical server id for actions that hit the server (edit / info).
            // Same fallback chain as Forward below: rows loaded from SQLite /
            // history sync (common in GROUP chats) may carry the server id in
            // `id`/`messageId` with `serverMessageId` unset — requiring only
            // `serverMessageId` hid Edit/Info for perfectly server-acked rows.
            const serverActionId = [selMsg?.serverMessageId, selMsg?.messageId, selMsg?.id]
              .map((v) => (v == null ? '' : String(v)))
              .find((v) => v && !v.startsWith('temp_')) || null;
            const hasServerId = Boolean(serverActionId);
            const canEdit = selectedMessage.length === 1 && isOwnMsg && selMsg?.type === 'text' && !selMsg?.isDeleted && hasServerId
              && canEditMessage({ ...selMsg, serverMessageId: serverActionId }, { chat: editPolicyChat, myUserId: currentUserId, isOwn: isOwnMsg });
            const isTextMsg = selMsg?.type === 'text';
            // View-once messages can never be forwarded or copied.
            const isViewOnceSel = Boolean(selMsg?.isViewOnce || selMsg?.payload?.isViewOnce);
            // Copy allowed whenever the message has any text — including a media caption.
            const hasCopyableText = Boolean(selMsg?.text && String(selMsg.text).trim().length > 0) && !isViewOnceSel;
            const canReport = selectedMessage.length === 1 && selMsg && !isOwnMsg && !selMsg?.isDeleted;
            const canCancelSchedule = selectedMessage.length === 1 && (selMsg?.status === 'scheduled' || selMsg?.status === 'processing') && isOwnMsg
              && !(Date.parse(selMsg?.scheduleTime || selMsg?.payload?.scheduleTime || '') <= Date.now());
            return (
              // Selection actions only — the count lives in the header's own
              // selection bar, and the icons stay compact so a fully-loaded
              // toolbar (delete/copy/reply/forward/edit/info) still fits.
              <View style={{ flexDirection: 'row', alignItems: 'center', flexShrink: 1 }}>
                {/* Cancel Scheduled */}
                {canCancelSchedule && (
                  <TouchableOpacity
                    onPress={() => {
                      const msgId = selMsg.serverMessageId || selMsg.id;
                      cancelScheduledMessage(msgId);
                      clearSelectedMessages();
                      setReactionMsgId(null);
                    }}
                    style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                    <Ionicons name="time-outline" size={22} color={theme.colors.dangerText} />
                  </TouchableOpacity>
                )}
                {/* Delete */}
                <TouchableOpacity
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
                    setReactionMsgId(null);
                    handleDeleteSelected();
                  }}
                  style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                  <Ionicons name="trash-outline" size={22} color={theme.colors.primaryTextColor} />
                </TouchableOpacity>
                {/* Copy — text messages AND media captions */}
                {selectedMessage.length === 1 && hasCopyableText && (
                  <TouchableOpacity
                    onPress={() => {
                      const Clipboard = require('expo-clipboard');
                      Clipboard.setStringAsync(selMsg?.text || '');
                      if (Platform.OS === 'android') {
                        const { ToastAndroid: T } = require('react-native');
                        T.show('Copied', T.SHORT);
                      }
                      clearSelectedMessages();
                      setReactionMsgId(null);
                    }}
                    style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                    <Ionicons name="copy-outline" size={22} color={theme.colors.primaryTextColor} />
                  </TouchableOpacity>
                )}
                {/* Reply */}
                {selectedMessage.length === 1 && selMsg && !selMsg?.isDeleted && (
                  <TouchableOpacity
                    onPress={() => {
                      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                      setReactionMsgId(null);
                      clearSelectedMessages();
                      startReply(selMsg);
                    }}
                    style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                    <MaterialCommunityIcons name="reply" size={24} color={theme.colors.primaryTextColor} />
                  </TouchableOpacity>
                )}
                {/* Forward */}
                {selectedMessage.length > 0 && (() => {
                  const selectedMsgs = selectedMessage
                    .map(id => messages.find(m => sameId(m.id, id) || sameId(m.serverMessageId, id) || sameId(m.tempId, id)))
                    .filter(m => m && !m.isDeleted && !(m.isViewOnce || m.payload?.isViewOnce));
                  // Server needs the MongoDB _id — use serverMessageId (which IS the _id)
                  // Fallback: if id is not a temp ID, it was set by acknowledgeMessage to the server _id
                  const forwardableIds = selectedMsgs.map(m => {
                    if (m.serverMessageId) return m.serverMessageId;
                    if (m.id && !String(m.id).startsWith('temp_')) return m.id;
                    return null;
                  }).filter(Boolean);
                  if (forwardableIds.length === 0) return null;
                  return (
                    <TouchableOpacity
                      onPress={() => {
                        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                        setReactionMsgId(null);
                        clearSelectedMessages();
                        navigation.navigate('ForwardMessage', {
                          messageIds: forwardableIds,
                          messages: selectedMsgs,
                        });
                      }}
                      style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                      <MaterialCommunityIcons name="share" size={24} color={theme.colors.primaryTextColor} />
                    </TouchableOpacity>
                  );
                })()}
                {/* Edit — own text message, server-acked, not deleted */}
                {canEdit && (
                  <TouchableOpacity
                    onPress={() => {
                      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                      setReactionMsgId(null);
                      startEditMessage(selMsg);
                    }}
                    style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                    <MaterialIcons name="edit" size={22} color={theme.colors.primaryTextColor} />
                  </TouchableOpacity>
                )}
                {/* Message Info — only for own, non-deleted, server-acked
                    messages (receipts only exist once the server has the row;
                    a temp-id lookup just 404s the info screen). */}
                {selectedMessage.length === 1 && isOwnMsg && selMsg && !selMsg?.isDeleted && hasServerId && (
                  <TouchableOpacity
                    onPress={() => {
                      const mid = serverActionId;
                      const cid = selMsg.chatId || chatData?.chatId || chatData?._id;
                      clearSelectedMessages();
                      setReactionMsgId(null);
                      navigation.navigate('MessageInfo', {
                        messageId: mid,
                        chatId: cid,
                        message: {
                          text: selMsg.text,
                          mediaUrl: selMsg.mediaUrl,
                          type: selMsg.type,
                        },
                      });
                    }}
                    style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                    <Ionicons name="information-circle-outline" size={22} color={theme.colors.primaryTextColor} />
                  </TouchableOpacity>
                )}
                {/* Report Message — only for other's messages */}
                {canReport && (
                  <TouchableOpacity
                    onPress={() => {
                      setReactionMsgId(null);
                      clearSelectedMessages();
                      handleReportMessage(selMsg);
                    }}
                    style={{ paddingVertical: 8, paddingHorizontal: 7 }}>
                    <Ionicons name="flag-outline" size={22} color={theme.colors.danger} />
                  </TouchableOpacity>
                )}
              </View>
            );
          })() : (
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              {/* No calling yourself — the self chat has no peer to ring. */}
              {/* A business sender takes no calls (read-only inbox). */}
              {isBroadcastChat || isBusiness || isSelfChatId(chatData.chatId || chatData?._id || route?.params?.chatId) ? null : !isGroupChat ? (
                <CallButtons
                  peer={chatData.peerUser}
                  chatId={chatData.chatId || chatData?._id || route?.params?.chatId}
                />
              ) : (
                /* Group chat → the WhatsApp-style camera+chevron control:
                   Voice call / Video call (rings every other member) and
                   "Select people" (rings only a chosen subset). Always
                   rendered for a group — when the member list hasn't loaded
                   yet the tap explains, instead of the button not existing.
                   groupId uses the same fallback chain as handleOpenContactInfo,
                   because the picker sheets re-fetch members with viewGroup({ groupId }). */
                <GroupCallButtons
                  peers={groupCallPeers}
                  groupId={chatData?.groupId || chatData?.group?._id || chatData?.chatId
                    || chatData?._id || route?.params?.chatId}
                  groupName={liveChannel?.chatName
                    ?? (chatData?.chatName || chatData?.group?.name || chatData?.groupName)}
                  groupAvatar={liveChannel?.chatAvatar !== undefined
                    ? liveChannel.chatAvatar
                    : (chatData?.chatAvatar || chatData?.group?.avatar || chatData?.groupAvatar)}
                  // Lets the button refuse to ring a half-resolved roster (which
                  // startCall would silently downgrade to a 1:1 call).
                  memberCount={liveMemberCount
                    ?? (chatData?.group?.memberCount || chatData?.members?.length || chatData?.memberCount || 0)}
                  // Lets the backend post the "call" message into THIS thread.
                  chatId={chatData?.chatId || chatData?._id || route?.params?.chatId}
                />
              )}
              {isChatMuted && (
                <View style={{ marginRight: 8 }}>
                  <Ionicons name="notifications-off" accessibilityLabel="Muted" size={20} color={theme.colors.iconColor} />
                </View>
              )}
              {/* No filled circle behind the glyph: the video and call icons
                  next to it are bare, so the chip made the menu look like a
                  different KIND of control instead of the third icon in the
                  row. Padding stays for the touch target. */}
              <TouchableOpacity
                onPress={openChatMenu}
                activeOpacity={0.7}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                accessibilityRole="button"
                accessibilityLabel="More options"
                style={{ padding: 8 }} >
                <Ionicons name="ellipsis-vertical" size={20} color={theme.colors.primaryTextColor} />
              </TouchableOpacity>
            </View>
          )}
        />

        {/* Search Bar — server search (useChatSearch); filter chips below. */}
        {showSearchBar && (
          <View onLayout={(e) => { const l = e.nativeEvent.layout; setSearchBarBottom(l.y + l.height); }}>
          <View style={{ 
            flexDirection: "row", 
            paddingHorizontal: 16, 
            paddingVertical: 8, 
            alignItems: "center", 
            backgroundColor: theme.colors.background,
          }}>
            <AppSearchBar
              style={{ flex: 1 }}
              placeholder="Search messages..."
              value={chatSearch.query}
              onChangeText={onSearchQueryChange}
              onClear={() => onSearchQueryChange('')}
              onFocus={() => {
                if (Date.now() < ignoreSearchFocusUntilRef.current) { Keyboard.dismiss(); return; }
                if (chatSearch.hasCriteria) setSearchListOpen(true);
              }}
              returnKeyType="search"
              autoFocus
              inputRef={searchInputRef}
            />
            
            {!searchListOpen && searchPos >= 0 && chatSearch.rows.length > 0 && (
              <View style={{ flexDirection: 'row', marginLeft: 8, gap: 4 }}>
                <TouchableOpacity
                  onPress={() => setSearchListOpen(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Show search results"
                  style={{ 
                    backgroundColor: theme.colors.menuBackground, 
                    paddingHorizontal: 8, 
                    height: 40,
                    justifyContent: 'center',
                    borderRadius: 20,
                  }}
                >
                  <Text maxFontSizeMultiplier={1.2} style={{ fontSize: 12, color: theme.colors.primaryTextColor }}>
                    {searchPos + 1} of {chatSearch.rows.length}{chatSearch.hasMore ? '+' : ''}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity 
                  onPress={() => stepSearch('older')} 
                  disabled={searchPos >= chatSearch.rows.length - 1 && !chatSearch.hasMore}
                  accessibilityRole="button"
                  accessibilityLabel="Previous match"
                  hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                  style={{ 
                    backgroundColor: theme.colors.menuBackground, 
                    width: 40,
                    height: 40,
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: 20,
                    opacity: (searchPos >= chatSearch.rows.length - 1 && !chatSearch.hasMore) ? 0.4 : 1,
                  }}
                >
                  {chatSearch.loadingMore
                    ? <ActivityIndicator size="small" color={theme.colors.primaryTextColor} />
                    : <Ionicons name="chevron-up" size={16} color={theme.colors.primaryTextColor} />}
                </TouchableOpacity>
                <TouchableOpacity 
                  onPress={() => stepSearch('newer')} 
                  disabled={searchPos <= 0}
                  accessibilityRole="button"
                  accessibilityLabel="Next match"
                  hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                  style={{ 
                    backgroundColor: theme.colors.menuBackground, 
                    width: 40,
                    height: 40,
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: 20,
                    opacity: searchPos <= 0 ? 0.4 : 1,
                  }}
                >
                  <Ionicons name="chevron-down" size={16} color={theme.colors.primaryTextColor} />
                </TouchableOpacity>
              </View>
            )}

            <TouchableOpacity 
              onPress={handleCloseSearchBar} 
              accessibilityRole="button"
              accessibilityLabel="Close search"
              hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
              style={{ 
                marginLeft: 8, 
                width: 40, 
                height: 40, 
                borderRadius: 20, 
                alignItems: 'center', 
                justifyContent: 'center', 
                backgroundColor: theme.colors.menuBackground,
              }}
            >
              <Ionicons name="close" size={20} color={theme.colors.primaryTextColor} />
            </TouchableOpacity>
          </View>
          <View style={{ backgroundColor: theme.colors.background }}>
            <SearchFilterChips
              type={chatSearch.type}
              dateFilter={chatSearch.dateFilter}
              onChangeType={onSearchTypeChange}
              onChangeDate={onSearchDateChange}
            />
          </View>
          </View>
        )}

        {/* NOTE: the save-contact / sync-contacts affordance lives ONLY on the
            user's profile screen (UserB) — a banner over the thread was noise
            on every open. See useSaveContact + UserB.jsx. */}

        {/* Messages List — first-paint loading states render HERE (inside the
            messages region only) so the header above and the input bar/footer
            below stay visible. Priority: error > skeleton > sub-threshold blank
            > search-empty > the real list. */}
        {(initialLoading && loadTimedOut) ? (
          // error state — local read never produced anything; offer a retry.
          <View style={{ flex: 1, backgroundColor: theme.colors.background, justifyContent: "center", alignItems: "center", padding: 24 }}>
            <Text style={{ color: theme.colors.placeHolderTextColor, fontSize: 14, marginBottom: 14, textAlign: "center" }}>
              Couldn't load messages. Check your connection and try again.
            </Text>
            <TouchableOpacity
              onPress={() => { setLoadTimedOut(false); onRefresh && onRefresh(); }}
              style={{ paddingHorizontal: 22, paddingVertical: 10, borderRadius: 22, backgroundColor: theme.colors.themeColor }}
            >
              <Text style={{ color: "#fff", fontSize: 14, fontFamily: "Roboto-Medium" }}>Retry</Text>
            </TouchableOpacity>
          </View>
        ) : showSkeleton ? (
          // small spinner — only past the ~200ms threshold, kept ≥300ms so it
          // never flickers; centered in just the message area. Transparent
          // background so the chat wallpaper shows through (header + chat bar
          // also remain visible).
          <View style={{ flex: 1, backgroundColor: "transparent", justifyContent: "center", alignItems: "center" }}>
            <ActivityIndicator size="small" color={theme.colors.themeColor} />
          </View>
        ) : initialLoading ? (
          // sub-threshold beat: plain themed message area, no spinner/flash.
          <View style={{ flex: 1, backgroundColor: theme.colors.background }} />
        ) : isSearching && messages.length === 0 ? (
          <View style={{ flex: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 32 }}>
            <Ionicons name="search-outline" size={64} color={theme.colors.placeHolderTextColor} />
            <Text style={{
              marginTop: 16,
              fontSize: 15,
              color: theme.colors.placeHolderTextColor,
              textAlign: 'center',
              fontFamily: "Roboto-Regular",
            }}>
              No messages found
            </Text>
          </View>
        ) : (
          <View style={{ flex: 1 }}>
          <FlatList
            ref={flatListRef}
            // Every message is here. A bubble still waiting on its translation
            // renders TranslatingBubble in place of its text, so nothing is
            // hidden and nothing paints in the sender's language first. See
            // the translatingKeys memo.
            data={renderableMessages}
            keyExtractor={getMessageKey}
            renderItem={renderChatsItem}
            // Download/upload state lives OUTSIDE the `messages` array (in
            // useChatLogic + local failedLocalMedia), so a completed download
            // doesn't change any item's identity. Without extraData the
            // already-mounted media row is never re-rendered and the freshly
            // downloaded file:// image stays blank until the row is recycled.
            // Feed those state maps in so VirtualizedList re-renders the cell.
            extraData={mediaRenderExtra}
            inverted
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              paddingBottom: 8,
              paddingTop: 8,
              flexGrow: 1,
            }}
            showsVerticalScrollIndicator={false}
            // First-paint budget. renderChatsItem builds a message bubble inline
            // (media tiles, reply quote, reactions, status ticks) rather than
            // rendering a memoized row component, so each row is expensive and
            // the initial batch is rendered SYNCHRONOUSLY before the screen can
            // show anything. 15 rows was several frames of work on mid-range
            // Android; 8 fills a screen and the rest stream in via
            // maxToRenderPerBatch on the very next tick.
            initialNumToRender={8}
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}

            ListHeaderComponent={renderTypingIndicator}

            onEndReached={!isSearching ? loadMoreMessages : undefined}
            onEndReachedThreshold={0.3}

            onScroll={(e) => { if (menuFor) closeMessageMenu(); handleScroll(e); }}
            onScrollBeginDrag={handleScrollBeginDrag}
            onScrollEndDrag={handleScrollEndDrag}
            onMomentumScrollBegin={handleMomentumScrollBegin}
            onMomentumScrollEnd={handleMomentumScrollEnd}
            scrollEventThrottle={16}
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={viewabilityConfig}

            removeClippedSubviews={Platform.OS === 'android'}
            maxToRenderPerBatch={scrollWalkBoost ? 20 : 10}
            updateCellsBatchingPeriod={scrollWalkBoost ? 16 : 50}
            windowSize={11}
            ListFooterComponent={!isSearching ? renderFooter : null}
            // In a focus window rows are PREPENDED at index 0 as it grows: keep
            // the view still (no autoscroll-to-newest, which would skip them).
            maintainVisibleContentPosition={focusAnchorId ? FOCUS_MVCP : LIVE_MVCP}
            // Grows the focus window even when the list sits at offset 0 and
            // stops sending scroll events.
            onStartReached={focusAnchorId ? focusExpandIfIdle : undefined}
            onStartReachedThreshold={1}
            onScrollToIndexFailed={(info) => {
              // Target row not measured yet: no animation (an animated scroll
              // across hundreds of rows took seconds and stopped short). The
              // caller's walk (scrollToRowReliably) retries the target.
              scrollFailRef.current = { index: info.index, at: Date.now(), avg: info.averageItemLength };
              // A walk (scrollToRowReliably) does its own, relative jumps.
              if (scrollWalkActiveRef.current) return;
              // Jump to the estimated offset (renders the rows there).
              flatListRef.current?.scrollToOffset({
                offset: info.averageItemLength * info.index, animated: false,
              });
              // Callers without a walk (in-chat search next/prev): one retry,
              // as before.
              if (!scrollWalkTimerRef.current) {
                setTimeout(() => {
                  try {
                    flatListRef.current?.scrollToIndex({ index: info.index, animated: false, viewPosition: 0.5 });
                  } catch {}
                }, 300);
              }
            }}
          />
          {/* Empty-state overlay — rendered outside the inverted list so it is
              never affected by the inversion transform (fixes mirrored text on
              Android new arch, correct on iOS too). */}
          {!isSearching && !isLoadingInitial && messages.length === 0 && (
            <View style={StyleSheet.absoluteFill} pointerEvents="none">
              {renderChatEmptyState()}
            </View>
          )}
          </View>
        )}

        {inlineToast ? (
          <View pointerEvents="none" style={{ position: 'absolute', bottom: 96, left: 24, right: 24, alignItems: 'center', zIndex: 62, elevation: 62 }}>
            <View accessibilityLabel={inlineToast} style={{ paddingHorizontal: 16, paddingVertical: 10, borderRadius: 20, backgroundColor: 'rgba(30,30,30,0.92)' }}>
              <Text style={{ fontSize: 14, color: '#fff', textAlign: 'center' }}>{inlineToast}</Text>
            </View>
          </View>
        ) : null}

        {(goToDateBusy || searchJumpBusy) && (
          <View pointerEvents="none" style={{ position: 'absolute', top: (showSearchBar && searchBarBottom ? searchBarBottom : 74) + 12, left: 0, right: 0, alignItems: 'center', zIndex: 61, elevation: 61 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18, backgroundColor: theme.colors.menuBackground }}>
              <ActivityIndicator size="small" color={theme.colors.themeColor} />
              <Text style={{ fontSize: 13, color: theme.colors.primaryTextColor }}>Finding messages…</Text>
            </View>
          </View>
        )}

        {showSearchBar && searchListOpen && chatSearch.hasCriteria && searchBarBottom > 0 && (
          <Reanimated.View
            style={[
              {
                position: 'absolute', top: searchBarBottom, left: 0, right: 0, bottom: 0,
                zIndex: 60, elevation: 60, backgroundColor: theme.colors.background,
              },
              rootKeyboardStyle,
            ]}
          >
            <SearchResultsList
              rows={chatSearch.rows}
              query={chatSearch.query}
              loading={chatSearch.loading}
              loadingMore={chatSearch.loadingMore}
              hasMore={chatSearch.hasMore}
              offline={chatSearch.offline}
              searched={chatSearch.searched}
              onLoadMore={chatSearch.loadMore}
              onPick={pickSearchRow}
              senderLabel={searchSenderLabel}
              selectedId={searchPos >= 0 ? chatSearch.rows[searchPos]?.id : null}
            />
          </Reanimated.View>
        )}

        <Animated.View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: showSearchBar ? (searchBarBottom || 108) : 74,
            left: 0,
            right: 0,
            alignItems: 'center',
            opacity: stickyDateOpacity,
            transform: [
              { scale: stickyDateScale },
              {
                translateY: stickyDateOpacity.interpolate({ inputRange: [0, 1], outputRange: [-6, 0] }),
              },
            ],
            zIndex: 11,
          }}
        >
          <View
            style={{
              minWidth: 88,
              borderRadius: 14,
              overflow: 'hidden',
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: dateChipColors(theme).border,
              backgroundColor: dateChipColors(theme).bg,
              shadowColor: theme.colors.shadow,
              shadowOffset: { width: 0, height: 2 },
              shadowOpacity: 0.16,
              shadowRadius: 4,
              elevation: 4,
            }}
          >

            <Text
              maxFontSizeMultiplier={1.2}
              style={{
                fontSize: 12,
                color: dateChipColors(theme).text,
                fontFamily: 'Roboto-Medium',
                textAlign: 'center',
                paddingHorizontal: 12,
                paddingVertical: 5,
              }}
            >
              {stickyDateLabel}
            </Text>
          </View>
        </Animated.View>

        {/* Manual reload indicator */}
        {isManualReloading && (
          <View
            pointerEvents="none"
            style={{ 
              position: 'absolute', 
              top: 74, 
              left: 0, 
              right: 0, 
              alignItems: 'center',
            }}
          >
            <View style={{ 
              flexDirection: 'row', 
              alignItems: 'center', 
              backgroundColor: theme.colors.menuBackground, 
              borderRadius: 20, 
              paddingHorizontal: 14, 
              paddingVertical: 8, 
              borderWidth: 1, 
              borderColor: theme.colors.borderColor,
              shadowColor: theme.colors.shadow,
              shadowOffset: { width: 0, height: 2 },
              shadowOpacity: 0.1,
              shadowRadius: 3,
              elevation: 3,
            }}>
              <ActivityIndicator size="small" color={theme.colors.themeColor} />
              <Text style={{ 
                marginLeft: 8, 
                color: theme.colors.primaryTextColor, 
                fontSize: 12,
                fontFamily: "Roboto-Medium",
              }}>
                Reloading messages...
              </Text>
            </View>
          </View>
        )}

        {/* Scroll to bottom button */}
        {showScrollButton && (
          <TouchableOpacity
            onPress={handleScrollToLatest}
            accessibilityRole="button"
            accessibilityLabel={newMessagesCount > 0 ? `Scroll to latest, ${newMessagesCount} new messages` : 'Scroll to latest message'}
            style={{ 
              position: 'absolute', 
              right: 16, 
              bottom: 78, 
              width: 44, 
              height: 44, 
              borderRadius: 22, 
              backgroundColor: theme.colors.menuSurface, 
              alignItems: 'center', 
              justifyContent: 'center', 
              // borderWidth: 1, 
              // borderColor: theme.colors.themeColor,
              // shadowColor: "#000",
              // shadowOffset: { width: 0, height: 2 },
              // shadowOpacity: 0.2,
              // shadowRadius: 3,
              // elevation: 4,
            }}
          >
            <Ionicons name="arrow-down" size={20} color={theme.colors.link} />
            {newMessagesCount > 0 && (
              <View style={{ 
                position: 'absolute', 
                top: -6, 
                right: -4, 
                minWidth: 20, 
                height: 20, 
                borderRadius: 10, 
                backgroundColor: theme.colors.themeColor, 
                alignItems: 'center', 
                justifyContent: 'center', 
                paddingHorizontal: 5,
                borderWidth: 1.5,
                borderColor: theme.colors.background,
              }}>
 <Text maxFontSizeMultiplier={1.2} style={{ 
                  fontSize: 11, 
                  color: '#FFFFFF', 
                  fontFamily: 'Roboto-Medium',
                }}>
                  {newMessagesCount > 99 ? '99+' : newMessagesCount}
                </Text>
              </View>
            )}
          </TouchableOpacity>
        )}

        {isRecordingAudio && (
          <Animated.View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              paddingHorizontal: 14,
              paddingVertical: 10,
              backgroundColor: isDarkMode ? theme.colors.cardBackground : '#fff',
              opacity: recBarAnim,
              transform: [{ translateY: recBarAnim.interpolate({ inputRange: [0, 1], outputRange: [30, 0] }) }],
            }}
          >
            {/* Red pulsing dot + timer */}
            <Animated.View style={{ opacity: recPulseAnim, width: 12, height: 12, borderRadius: 6, backgroundColor: '#FF3B30', marginRight: 10 }} />
            <Text style={{ color: theme.colors.primaryTextColor, fontFamily: 'Roboto-Medium', fontSize: 16, minWidth: 50 }}>
              {recordingDurationLabel}
            </Text>

            {/* Voice waveform bars */}
            <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', height: 32, marginHorizontal: 8 }}>
              {recWaveAnims.map((anim, i) => (
                <Animated.View
                  key={i}
                  style={{
                    width: 3,
                    marginHorizontal: 1,
                    borderRadius: 1.5,
                    backgroundColor: theme.colors.themeColor,
                    height: 28,
                    transform: [{ scaleY: anim }],
                  }}
                />
              ))}
            </View>

            {/* Delete (cancel) button */}
            <TouchableOpacity
              onPress={() => stopVoiceRecording({ cancel: true })}
              accessibilityRole="button"
              accessibilityLabel="Cancel voice recording"
              style={{ width: 40, height: 40, borderRadius: 20, justifyContent: 'center', alignItems: 'center', marginRight: 6 }}
            >
              <Ionicons name="trash-outline" size={22} color="#FF3B30" />
            </TouchableOpacity>

            {/* Send (stop + send) button */}
            <TouchableOpacity
              onPress={() => stopVoiceRecording({ cancel: false })}
              accessibilityRole="button"
              accessibilityLabel="Send voice recording"
              style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: theme.colors.themeColor, justifyContent: 'center', alignItems: 'center' }}
            >
              <Ionicons name="send" size={18} color="#fff" style={{ marginLeft: 2 }} />
            </TouchableOpacity>
          </Animated.View>
        )}

        {/* Reply preview bar */}
        {replyTarget && !editingMessage && (
          <ReplyPreviewBox
            replyTarget={replyTarget}
            currentUserId={currentUserId}
            onClose={cancelReply}
            theme={theme}
            chatColor={chatColor}
            isDarkMode={isDarkMode}
          />
        )}

        {/* Edit mode bar */}
        {editingMessage && (
          <View style={{
            flexDirection: 'row',
            alignItems: 'center',
            paddingHorizontal: 12,
            paddingVertical: 8,
            backgroundColor: theme.colors.cardBackground,
            borderTopWidth: 1,
            borderTopColor: theme.colors.borderColor,
          }}>
            <View style={{
              width: 3,
              height: '100%',
              minHeight: 28,
              backgroundColor: theme.colors.themeColor,
              borderRadius: 2,
              marginRight: 10,
            }} />
            <View style={{ flex: 1 }}>
              <Text style={{
                fontSize: 12,
                fontFamily: 'Roboto-SemiBold',
                color: theme.colors.themeColor,
              }}>
                Editing
              </Text>
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 13,
                  fontFamily: 'Roboto-Regular',
                  color: theme.colors.secondaryTextColor,
                }}
              >
                {editingMessage.text}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => {
                cancelEditMessage();
                handleTextChange('');
              }}
              style={{ padding: 8 }}
            >
              <Ionicons name="close-circle" size={22} color={theme.colors.placeHolderTextColor} />
            </TouchableOpacity>
          </View>
        )}

        {isBroadcastChat ? (
          // Read-only broadcast channel: no composer — users can only read.
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingVertical: 14, paddingHorizontal: 20, backgroundColor: isDarkMode ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)', borderTopWidth: 0.5, borderTopColor: theme.colors.borderColor }}>
            <Ionicons name="megaphone-outline" size={16} color={theme.colors.placeHolderTextColor} style={{ marginRight: 8 }} />
            <Text style={{ fontFamily: 'Roboto-Regular', fontSize: 13, color: theme.colors.placeHolderTextColor }}>Only the admin can post in this channel.</Text>
          </View>
        ) : isBusiness ? (
          // Read-only business chat: updates only — no composer at all.
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingVertical: 14, paddingHorizontal: 20, backgroundColor: isDarkMode ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)', borderTopWidth: 0.5, borderTopColor: theme.colors.borderColor }}>
            <Ionicons name="storefront-outline" size={16} color={theme.colors.placeHolderTextColor} style={{ marginRight: 8 }} />
            <Text style={{ flexShrink: 1, textAlign: 'center', fontFamily: 'Roboto-Regular', fontSize: 13, color: theme.colors.placeHolderTextColor }}>{BUSINESS_COMPOSER_NOTICE}</Text>
          </View>
        ) : contactBlockedHide ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12, paddingHorizontal: 20, backgroundColor: isDarkMode ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)', borderTopWidth: 0.5, borderTopColor: theme.colors.borderColor }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1 }}>
              <Ionicons name="ban-outline" size={16} color={theme.colors.placeHolderTextColor} style={{ marginRight: 8 }} />
              <Text style={{ fontFamily: 'Roboto-Regular', fontSize: 13, color: theme.colors.placeHolderTextColor }}>You blocked this contact.</Text>
            </View>
            <TouchableOpacity onPress={handleUnblockFromChat} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <Text style={{ fontFamily: 'Roboto-Medium', fontSize: 14, color: theme.colors.primaryColor || '#03b0a2' }}>Unblock</Text>
            </TouchableOpacity>
          </View>
        ) : (messagingDisabled || amBlocked || amNotGroupMember) ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingVertical: 14, paddingHorizontal: 20, backgroundColor: isDarkMode ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)', borderTopWidth: 0.5, borderTopColor: theme.colors.borderColor }}>
            <Ionicons name="lock-closed-outline" size={16} color={theme.colors.placeHolderTextColor} style={{ marginRight: 8 }} />
            <Text style={{ fontFamily: 'Roboto-Regular', fontSize: 13, color: theme.colors.placeHolderTextColor }}>{amNotGroupMember ? "You can't send messages because you're no longer a member of this group." : amBlocked ? "You can't send messages because your account has been blocked." : messagingDisabledText}</Text>
          </View>
        ) : (
          <ChatInputBar
            ref={chatInputRef}
            theme={theme}
            isDarkMode={isDarkMode}
            chatColor={chatColor}
            text={text}
            pendingMedia={editingMessage ? null : pendingMedia}
            isInputFocused={isInputFocused}
            isSearching={isSearching}
            showEmojiPanel={showEmojiPanel}
            onTextChange={handleTextChangeWithMentions}
            onSelectionChange={isGroupChat ? handleMentionSelectionChange : undefined}
            onFocus={() => { setIsInputFocused(true); setShowEmojiPanel(false); }}
            onBlur={() => setIsInputFocused(false)}
            onOpenEmoji={handleOpenEmojiPanel}
            onOpenAttachment={editingMessage ? undefined : handleToggleMediaOptions}
            onRemovePendingMedia={() => setPendingMedia(null)}
            onToggleViewOnce={() => setPendingMedia((prev) => (prev ? { ...prev, viewOnce: !prev.viewOnce } : prev))}
            onSubmit={handleSubmitInput}
            onSchedule={scheduleMessage}
            canSchedule={!editingMessage && !replyTarget && !pendingMedia}
            mentionSuggestionsNode={isGroupChat ? (
              <MentionSuggestions
                suggestions={mentionSuggestions}
                onSelect={handleMentionSelect}
                theme={theme}
                isDarkMode={isDarkMode}
                visible={showMentionSuggestions}
              />
            ) : null}
          />
        )}

        {/* Emoji Panel — WhatsApp style, replaces keyboard */}
        {showEmojiPanel && (
          <View style={{
            height: Math.max(keyboardHeight, 280),
            backgroundColor: isDarkMode ? theme.colors.cardBackground : '#F0F2F5',
            borderTopWidth: 0,
            borderTopColor: theme.colors.borderColor,
          }}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0, height: 44 }}
              contentContainerStyle={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 18 }}
            >
              {emojiSectionsMeta.map((section) => {
                const active = section.key === activeEmojiSection;
                return (
                  <TouchableOpacity
                    key={section.key}
                    onPress={() => setActiveEmojiSection(section.key)}
                    activeOpacity={0.7}
                    style={{
                      height: 44,
                      alignItems: 'center',
                      justifyContent: 'center',
                      paddingHorizontal: 6,
                      borderBottomWidth: 2,
                      borderBottomColor: active ? theme.colors.themeColor : 'transparent',
                    }}
                  >
                    <Ionicons
                      name={section.icon}
                      size={20}
                      color={active
                        ? theme.colors.themeColor
                        : (isDarkMode ? 'rgba(224,236,245,0.5)' : '#999')}
                    />
                  </TouchableOpacity>
                );
              })}
            </ScrollView>

            <ScrollView
              showsVerticalScrollIndicator={false}
              style={{ flex: 1, }}
              contentContainerStyle={{
                flexDirection: 'row',
                flexWrap: 'wrap',
                paddingHorizontal: 6,
                paddingBottom: 10,
              }}
            >
              {activeEmojiList.map((emoji, index) => (
                <TouchableOpacity
                  key={`${emoji}_${index}`}
                  onPress={() => handleSelectEmoji(emoji)}
                  activeOpacity={0.7}
                  style={{
                    width: '14.28%',
                    alignItems: 'center',
                    justifyContent: 'center',
                    paddingVertical: 7,
                  }}
                >
                  <Text style={{ fontSize: 28 }}>{emoji}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>

            {/* Backspace button */}
            <View style={{
              flexDirection: 'row',
              justifyContent: 'flex-end',
              paddingHorizontal: 12,
              paddingBottom: Platform.OS === 'ios' ? 20 : 8,
              paddingTop: 4,
              borderTopWidth: 0.5,
              borderTopColor: isDarkMode ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
            }}>
              <TouchableOpacity
                onPress={() => {
                  // Remove last emoji or character
                  if (text && text.length > 0) {
                    // Handle multi-codepoint emoji
                    const arr = [...text];
                    arr.pop();
                    handleTextChange(arr.join(''));
                  }
                }}
                activeOpacity={0.7}
                style={{
                  width: 44,
                  height: 36,
                  borderRadius: 8,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: isDarkMode ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)',
                }}
              >
                <Ionicons name="backspace-outline" size={22} color={isDarkMode ? '#ccc' : '#555'} />
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* ─── REDESIGNED 3-DOT DROPDOWN (WhatsApp-style popover) ─── */}
        <Modal visible={showMenu} transparent animationType="none" onRequestClose={closeChatMenu} statusBarTranslucent>
          {/* Translucent tap-catcher — the dropdown floats over the chat */}
          <TouchableOpacity
            activeOpacity={1}
            onPress={closeChatMenu}
            style={[
              chatMenuStyles.popoverRoot,
              // Dark mode can take a heavier scrim; over a light UI the same
              // value reads as a black wash, so it is lightened there.
              { backgroundColor: isDarkMode ? 'rgba(0,0,0,0.42)' : 'rgba(0,0,0,0.18)' },
            ]}
          >
            {/* The dropdown card itself. transformOrigin via small offset and scale
                + opacity gives the impression of popping out of the 3-dot icon. */}
            <Animated.View
              pointerEvents="box-none"
              style={[
                chatMenuStyles.popoverCard,
                {
                  backgroundColor: menuSurface,
                  borderColor: menuBorder,
                  opacity: menuOpacityAnim,
                  transform: [
                    { scale: menuScaleAnim },
                    { translateX: menuOpacityAnim.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) },
                    { translateY: menuOpacityAnim.interpolate({ inputRange: [0, 1], outputRange: [-6, 0] }) },
                  ],
                },
              ]}
            >
              <ChatMenuItem
                icon="search-outline"
                iconLib="Ionicons"
                label="Search"
                onPress={() => { closeChatMenu(); setTimeout(() => handleToggleSearchBar(), 140); }}
                theme={theme}
                isDark={isDarkMode}
              />
              <ChatMenuItem
                icon="calendar-outline"
                iconLib="Ionicons"
                label="Go to date"
                onPress={() => { closeChatMenu(); setTimeout(() => setGoToDateOpen(true), Platform.OS === 'ios' ? 380 : 140); }}
                theme={theme}
                isDark={isDarkMode}
              />
              <ChatMenuItem
                icon="person-outline"
                iconLib="Ionicons"
                label="Contact info"
                onPress={() => { closeChatMenu(); setTimeout(() => handleOpenContactInfo(), 140); }}
                theme={theme}
                isDark={isDarkMode}
              />
              {/* Load older messages — WhatsApp-style backfill of history from the
                  server. Only shown while older messages remain (hasMoreMessages). */}
              {/* {hasMoreMessages && (
                <ChatMenuItem
                  icon="history"
                  iconLib="MaterialCommunityIcons"
                  label={isLoadingOlder ? 'Loading older messages…' : 'Load older messages'}
                  onPress={() => {
                    closeChatMenu();
                    setTimeout(async () => {
                      if (isLoadingOlder || !hasMoreMessages) return;
                      setIsLoadingOlder(true);
                      if (Platform.OS === 'android') {
                        const { ToastAndroid: T } = require('react-native');
                        T.show('Loading older messages…', T.SHORT);
                      }
                      try { await loadMoreMessages?.(); } catch (_) {} finally { setIsLoadingOlder(false); }
                    }, 140);
                  }}
                  theme={theme}
                  isDark={isDarkMode}
                />
              )} */}
              <View style={[chatMenuStyles.popoverDivider, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)' }]} />

              <ChatMenuItem
                icon="delete-sweep-outline"
                iconLib="MaterialCommunityIcons"
                label="Clear chat"
                onPress={handleClearChatOptions}
                theme={theme}
                isDark={isDarkMode}
                isDanger
              />
              {/* "Clear for everyone" is not offered in channels (broadcast), nor in
                  the self chat — only in real one-to-one and group chats. */}
              {!isBroadcastChat && !isSelfChatOpen && (
                <ChatMenuItem
                  icon="broom"
                  iconLib="MaterialCommunityIcons"
                  label="Clear for everyone"
                  onPress={handleDeleteForEveryone}
                  theme={theme}
                  isDark={isDarkMode}
                  isDanger
                />
              )}
            </Animated.View>
          </TouchableOpacity>
        </Modal>

        <DatePickerSheet
          visible={goToDateOpen}
          mode="single"
          title="Go to date"
          onCancel={() => setGoToDateOpen(false)}
          onConfirm={goToDate}
        />

        {/* ─── CLEAR CHAT CONFIRMATION ─── */}
        <Modal
          animationType="fade"
          transparent
          visible={clearChatModalVisible}
          statusBarTranslucent
          onRequestClose={() => { if (!isClearingChat) setClearChatModalVisible(false); }}
        >
          <TouchableOpacity
            activeOpacity={1}
            onPress={() => { if (!isClearingChat) setClearChatModalVisible(false); }}
            style={chatMenuStyles.confirmOverlay}
          >
            <TouchableOpacity activeOpacity={1} style={[chatMenuStyles.confirmCard, { backgroundColor: menuSurface, borderColor: menuBorder }]}>
              <View style={chatMenuStyles.confirmIconWrap}>
                <MaterialIcons name="delete-sweep" size={30} color="#E06A6A" />
              </View>
              <Text style={[chatMenuStyles.confirmTitle, { color: theme.colors.primaryTextColor }]}>
                Clear this chat?
              </Text>
              <Text style={[chatMenuStyles.confirmSubtitle, { color: theme.colors.placeHolderTextColor }]}>
                All messages will be removed from your device. The other person will still see them and can continue messaging you in this chat.
              </Text>

              <View style={chatMenuStyles.confirmActions}>
                <TouchableOpacity
                  onPress={() => setClearChatModalVisible(false)}
                  disabled={isClearingChat}
                  activeOpacity={0.7}
                  style={[chatMenuStyles.confirmCancelBtn, { borderColor: isDarkMode ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }]}
                >
                  <Text style={[chatMenuStyles.confirmCancelText, { color: theme.colors.primaryTextColor }]}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={onConfirmClearChat}
                  disabled={isClearingChat}
                  activeOpacity={0.7}
                  style={chatMenuStyles.confirmDangerBtn}
                >
                  {isClearingChat ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={chatMenuStyles.confirmDangerText}>Clear chat</Text>
                  )}
                </TouchableOpacity>
              </View>
            </TouchableOpacity>
          </TouchableOpacity>
        </Modal>

        {/* ─── DELETE FOR EVERYONE CONFIRMATION ─── */}
        <Modal
          animationType="fade"
          transparent
          visible={deleteEveryoneModalVisible}
          statusBarTranslucent
          onRequestClose={() => { if (!isDeletingEveryone) setDeleteEveryoneModalVisible(false); }}
        >
          <TouchableOpacity
            activeOpacity={1}
            onPress={() => { if (!isDeletingEveryone) setDeleteEveryoneModalVisible(false); }}
            style={chatMenuStyles.confirmOverlay}
          >
            <TouchableOpacity activeOpacity={1} style={[chatMenuStyles.confirmCard, { backgroundColor: menuSurface, borderColor: menuBorder }]}>
              <View style={chatMenuStyles.confirmIconWrap}>
                <MaterialCommunityIcons name="broom" size={30} color="#E06A6A" />
              </View>
              <Text style={[chatMenuStyles.confirmTitle, { color: theme.colors.primaryTextColor }]}>
                Clear chat for everyone?
              </Text>
              <Text style={[chatMenuStyles.confirmSubtitle, { color: theme.colors.placeHolderTextColor }]}>
                All messages will be cleared for both you and {chatData?.peerUser?.fullName || 'the other person'}. The chat stays in both lists, so you can keep messaging. This cannot be undone.
              </Text>

              <View style={chatMenuStyles.confirmActions}>
                <TouchableOpacity
                  onPress={() => setDeleteEveryoneModalVisible(false)}
                  disabled={isDeletingEveryone}
                  activeOpacity={0.7}
                  style={[chatMenuStyles.confirmCancelBtn, { borderColor: isDarkMode ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }]}
                >
                  <Text style={[chatMenuStyles.confirmCancelText, { color: theme.colors.primaryTextColor }]}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={onConfirmDeleteForEveryone}
                  disabled={isDeletingEveryone}
                  activeOpacity={0.7}
                  style={chatMenuStyles.confirmDangerBtn}
                >
                  {isDeletingEveryone ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={chatMenuStyles.confirmDangerText}>Clear for all</Text>
                  )}
                </TouchableOpacity>
              </View>
            </TouchableOpacity>
          </TouchableOpacity>
        </Modal>

        {/* Location share progress — a GPS fix can take several seconds */}
        {fetchingLocation && (
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              bottom: 96,
              alignSelf: 'center',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderRadius: 20,
              backgroundColor: isDarkMode ? 'rgba(31,44,51,0.96)' : 'rgba(11,20,26,0.85)',
              zIndex: 60,
              elevation: 8,
            }}
          >
            <ActivityIndicator size="small" color="#ffffff" />
            <Text style={{ color: '#ffffff', fontSize: 13, fontFamily: 'Roboto-Regular' }}>
              Getting your current location…
            </Text>
          </View>
        )}

        {/* View Once viewer — streams from the single-use URL; nothing is ever
            written to FileSystem/cache. Closing is final (server already
            marked the view consumed). Screen capture is blocked while open. */}
        <Modal
          visible={Boolean(viewOnceViewer)}
          transparent
          animationType="fade"
          onRequestClose={closeViewOnceViewer}
          statusBarTranslucent
        >
          <View style={{ flex: 1, backgroundColor: '#000' }}>
            <View style={{
              position: 'absolute', top: 0, left: 0, right: 0, zIndex: 20,
              flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
              paddingTop: insets.top + 8, paddingHorizontal: 14, paddingBottom: 10,
            }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <View style={{ width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, borderColor: '#FFFFFFAA', alignItems: 'center', justifyContent: 'center' }}>
                  <Text style={{ color: '#FFFFFFAA', fontSize: 11, fontWeight: '700' }}>1</Text>
                </View>
                <Text style={{ color: '#FFFFFFCC', fontSize: 14 }}>View once</Text>
              </View>
              <TouchableOpacity onPress={closeViewOnceViewer} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityRole="button" accessibilityLabel="Close">
                <Ionicons name="close" size={26} color="#FFFFFF" />
              </TouchableOpacity>
            </View>
            {viewOnceViewer ? (
              viewOnceViewer.mediaType === 'video' ? (
                <Video
                  source={{ uri: viewOnceViewer.streamUrl }}
                  style={{ flex: 1 }}
                  resizeMode={ResizeMode.CONTAIN}
                  shouldPlay
                  useNativeControls
                  onLoad={() => markViewOnceLoaded(viewOnceViewer)}
                  onError={onViewOnceLoadError}
                />
              ) : (
                <Image
                  source={{ uri: viewOnceViewer.streamUrl, cache: 'reload' }}
                  style={{ flex: 1 }}
                  resizeMode="contain"
                  onLoad={() => markViewOnceLoaded(viewOnceViewer)}
                  onError={onViewOnceLoadError}
                />
              )
            ) : null}
          </View>
        </Modal>

        {/* WhatsApp-style Media viewer modal */}
        <Modal visible={localMediaViewer.visible} transparent animationType="fade" onRequestClose={closeLocalMediaViewer} statusBarTranslucent>
          <View style={{ flex: 1, backgroundColor: '#000' }}>
            {/* ── Top bar ── */}
            <View style={{
              position: 'absolute', top: 0, left: 0, right: 0, zIndex: 20,
              paddingTop: Platform.OS === 'ios' ? 54 : (StatusBar.currentHeight || 24) + 10,
              paddingHorizontal: 12, paddingBottom: 10,
              backgroundColor: 'rgba(0,0,0,0.5)',
              flexDirection: 'row', alignItems: 'center',
            }}>
              <TouchableOpacity onPress={closeLocalMediaViewer} style={{ padding: 6 }}>
                <Ionicons name="arrow-back" size={24} color="#fff" />
              </TouchableOpacity>
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={{ color: '#fff', fontSize: 15, fontFamily: 'Roboto-SemiBold' }} numberOfLines={1}>
                  {isOutgoingMessage(localMediaViewer.message, currentUserId)
                    ? 'You'
                    : resolveContactName(
                        localMediaViewer.message?.senderId,
                        localMediaViewer.message?.senderName || chatData?.peerUser?.name || 'Photo',
                        groupMembersMap?.[localMediaViewer.message?.senderId]?.mobileNumber
                      )}
                </Text>
                {localMediaViewer.message?.time && (
                  <Text style={{ color: 'rgba(255,255,255,0.7)', fontSize: 11, fontFamily: 'Roboto-Regular' }}>
                    {localMediaViewer.message?.date ? `${localMediaViewer.message.date} • ${localMediaViewer.message.time}` : localMediaViewer.message.time}
                    {localMediaViewer.albumItems?.length > 1 ? `   •   ${localMediaViewer.albumIndex + 1} / ${localMediaViewer.albumItems.length}` : ''}
                  </Text>
                )}
              </View>
              {/* Action icons — right side. A business chat is read-only:
                  no Share (nothing leaves the chat), but Save-to-gallery stays. */}
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                {/* Share */}
                {isBusiness ? null : (
                <TouchableOpacity
                  onPress={async () => {
                    if (viewerDownload.active) return;
                    const msg = viewerActiveMessage();
                    const forIndex = localMediaViewer.albumItems ? localMediaViewer.albumIndex : null;
                    setViewerDownload({ active: true, progress: 0, forIndex });
                    try {
                      const localUri = await resolveFileForOpen(
                        msg,
                        (p) => setViewerDownload({ active: true, progress: p, forIndex }),
                        (cancelFn) => { viewerDownloadCancelRef.current = cancelFn; }
                      );
                      if (localUri && await Sharing.isAvailableAsync()) {
                        await Sharing.shareAsync(await withOriginalName(localUri, msg));
                      }
                    } catch (e) {
                      console.error('Share error:', e);
                    } finally {
                      viewerDownloadCancelRef.current = null;
                      setViewerDownload({ active: false, progress: 0, forIndex: null });
                    }
                  }}
                  style={{ padding: 8 }}
                >
                  <Ionicons name="share-social-outline" size={22} color="#fff" />
                </TouchableOpacity>
                )}
                {/* Save to gallery — one tap, no repeat permission prompt */}
                <TouchableOpacity
                  onPress={async () => {
                    if (viewerDownload.active) return;
                    const msg = viewerActiveMessage();
                    const forIndex = localMediaViewer.albumItems ? localMediaViewer.albumIndex : null;
                    setViewerDownload({ active: true, progress: 0, forIndex });
                    try {
                      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                      // Business media has no media record (mediaId null), so the
                      // normal download path can't fetch it: use the viewer's own
                      // file, else the api-media endpoint (services/businessMedia).
                      let bizTemp = null;
                      let localUri;
                      if (isBusiness) {
                        const shown = localMediaViewer.uri;
                        if (shown && String(shown).startsWith('file://')) {
                          localUri = shown;
                        } else {
                          bizTemp = await fetchBusinessMedia(msg).catch(() => null);
                          localUri = bizTemp;
                        }
                      } else {
                        localUri = await resolveFileForOpen(
                          msg,
                          (p) => setViewerDownload({ active: true, progress: p, forIndex }),
                          (cancelFn) => { viewerDownloadCancelRef.current = cancelFn; }
                        );
                      }
                      if (!localUri) {
                        if (isBusiness) Alert.alert('', 'This file is no longer available.');
                        return;
                      }
                      // Re-asks in context when photos was denied earlier.
                      const photosOk = await ensurePermission(PERMISSION_IDS.PHOTOS, {
                        purpose: 'Allow photo access to save this media to your gallery.',
                      });
                      if (!photosOk) return;
                      // Same album + same dialog-free path as an auto-download save, so a manual
      // save never raises Android's "Allow … to modify this photo?" prompt and
      // lands where the auto-saved media already lives.
      rememberGalleryAsset(msg, await saveAssetToAlbum(
        await ensureSaveableFileUri(localUri, msg),
        (msg?.type || '').toLowerCase() === 'video' ? 'TalksTry Video' : 'TalksTry Images',
      ));
                      if (bizTemp && bizTemp !== localMediaViewer.uri) deleteBusinessMedia(bizTemp);
                      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                      setViewerSavedToast(true);
                      if (viewerToastTimer.current) clearTimeout(viewerToastTimer.current);
                      viewerToastTimer.current = setTimeout(() => setViewerSavedToast(false), 2000);
                    } catch (e) {
                      console.error('Save error:', e);
                    } finally {
                      viewerDownloadCancelRef.current = null;
                      setViewerDownload({ active: false, progress: 0, forIndex: null });
                    }
                  }}
                  style={{ padding: 8 }}
                >
                  {viewerDownload.active && (viewerDownload.forIndex == null || viewerDownload.forIndex === localMediaViewer.albumIndex) ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Ionicons name="download-outline" size={22} color="#fff" />
                  )}
                </TouchableOpacity>
              </View>
            </View>

            {/* ── Album: horizontal swipe pager across every visual item ── */}
            {localMediaViewer.albumItems?.length ? (
              <View style={{ flex: 1 }}>
                <FlatList
                  ref={albumPagerRef}
                  data={localMediaViewer.albumItems}
                  horizontal
                  pagingEnabled
                  initialScrollIndex={localMediaViewer.albumIndex}
                  getItemLayout={(d, i) => ({ length: SCREEN_WIDTH, offset: SCREEN_WIDTH * i, index: i })}
                  keyExtractor={(p, i) => `album_page_${i}`}
                  showsHorizontalScrollIndicator={false}
                  onMomentumScrollEnd={(e) => {
                    const count = localMediaViewer.albumItems.length;
                    const idx = Math.max(0, Math.min(count - 1, Math.round(e.nativeEvent.contentOffset.x / SCREEN_WIDTH)));
                    if (idx !== localMediaViewer.albumIndex) {
                      setLocalMediaViewer((prev) => ({
                        ...prev,
                        albumIndex: idx,
                        uri: prev.albumItems?.[idx]?.uri || prev.uri,
                        type: prev.albumItems?.[idx]?.type || prev.type,
                      }));
                    }
                  }}
                  renderItem={({ item: page, index }) => (
                    <View style={{ width: SCREEN_WIDTH, height: '100%' }}>
                      {page.type === 'video' ? (
                        index === localMediaViewer.albumIndex ? (
                          <Video
                            ref={ref => { videoRefs.current[page.uri] = ref; }}
                            source={{ uri: toSecureMediaUri(page.uri) }}
                            onError={() => onAlbumPageError(index)}
                            style={{ width: '100%', height: '100%' }}
                            // iOS keeps native controls (they respect the home
                            // indicator); Android uses the custom bar below so the
                            // controls sit ABOVE the navigation buttons.
                            useNativeControls={Platform.OS === 'ios'}
                            onPlaybackStatusUpdate={Platform.OS === 'android' ? onViewerVideoStatus : undefined}
                            progressUpdateIntervalMillis={250}
                            resizeMode={ResizeMode.CONTAIN}
                            shouldPlay
                          />
                        ) : (
                          <View style={{ flex: 1, backgroundColor: '#000' }} />
                        )
                      ) : (
                        <GestureHandlerRootView style={{ flex: 1 }}>
                          {/* minPanPointers=2 → one-finger drag pages the album,
                              two-finger pan moves a zoomed image */}
                          <ImageZoom
                            uri={toSecureMediaUri(page.uri)}
                            onError={() => onAlbumPageError(index)}
                            minScale={1}
                            maxScale={5}
                            doubleTapScale={3}
                            minPanPointers={2}
                            isSingleTapEnabled
                            isDoubleTapEnabled
                            style={{ flex: 1 }}
                            resizeMode="contain"
                          />
                        </GestureHandlerRootView>
                      )}
                    </View>
                  )}
                />
                {localMediaViewer.albumIndex > 0 && (
                  <TouchableOpacity
                    onPress={() => viewerGoTo(localMediaViewer.albumIndex - 1)}
                    style={{ position: 'absolute', left: 8, top: '50%', marginTop: -20, width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center' }}
                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  >
                    <Ionicons name="chevron-back" size={24} color="#fff" />
                  </TouchableOpacity>
                )}
                {localMediaViewer.albumIndex < localMediaViewer.albumItems.length - 1 && (
                  <TouchableOpacity
                    onPress={() => viewerGoTo(localMediaViewer.albumIndex + 1)}
                    style={{ position: 'absolute', right: 8, top: '50%', marginTop: -20, width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center' }}
                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  >
                    <Ionicons name="chevron-forward" size={24} color="#fff" />
                  </TouchableOpacity>
                )}
              </View>
            ) : (
              <>
                {/* ── Image with pinch & double-tap zoom ── */}
                {localMediaViewer.type === 'image' && localMediaViewer.uri && (
                  <GestureHandlerRootView style={{ flex: 1 }}>
                    <ImageZoom
                      uri={toSecureMediaUri(localMediaViewer.uri)}
                      minScale={1}
                      maxScale={5}
                      doubleTapScale={3}
                      minPanPointers={1}
                      isSingleTapEnabled
                      isDoubleTapEnabled
                      style={{ flex: 1 }}
                      resizeMode="contain"
                      // Stored signed URL expired (S3 403) — one-shot heal via
                      // resolve, then swap the fresh URL into the open viewer.
                      // Local files don't expire; leave those errors alone.
                      onError={() => {
                        // Can't be shown at all (dead local file, or the
                        // server copy is gone) → close + "Couldn't download".
                        if (!/^https?:\/\//i.test(String(localMediaViewer.uri || ''))) {
                          failViewerMedia();
                          return;
                        }
                        const msg = viewerActiveMessage();
                        const mediaId = getResolvedMediaId(msg);
                        if (!mediaId) { failViewerMedia(); return; }
                        healExpiredMediaUrl(msg)
                          .then(() => {
                            const fresh = resolvedFullUrlRef.current[mediaId];
                            if (!fresh || fresh === localMediaViewer.uri) { failViewerMedia(); return; }
                            setLocalMediaViewer((prev) => (prev.visible ? { ...prev, uri: fresh } : prev));
                          })
                          .catch(() => failViewerMedia());
                      }}
                    />
                  </GestureHandlerRootView>
                )}

                {/* ── Video player ── */}
                {localMediaViewer.type === 'video' && localMediaViewer.uri && (
                  <Video
                    ref={ref => { videoRefs.current[localMediaViewer.uri] = ref; }}
                    source={{ uri: toSecureMediaUri(localMediaViewer.uri) }}
                    style={{ width: '100%', height: '100%' }}
                    // iOS: native controls (respect the home indicator). Android:
                    // custom bar below, lifted above the navigation buttons.
                    useNativeControls={Platform.OS === 'ios'}
                    onPlaybackStatusUpdate={Platform.OS === 'android' ? onViewerVideoStatus : undefined}
                    progressUpdateIntervalMillis={250}
                    resizeMode={ResizeMode.CONTAIN}
                    shouldPlay
                    onError={() => failViewerMedia()}
                  />
                )}
              </>
            )}

            {/* ── Android custom video control bar (above the nav bar) ──
                Only on Android + when the current item is a video. iOS keeps the
                native controls, which already sit above the home indicator. */}
            {Platform.OS === 'android' && localMediaViewer.type === 'video' && viewerVideoStatus.isLoaded && (
              <VideoViewerControls
                isPlaying={viewerVideoStatus.isPlaying}
                positionMillis={viewerVideoStatus.positionMillis}
                durationMillis={viewerVideoStatus.durationMillis}
                onTogglePlay={viewerTogglePlay}
                onSeek={viewerSeek}
                insetsBottom={insets.bottom}
                accent={theme.colors.themeColor}
              />
            )}

            {/* ── Save/share fetch progress: ring with REAL byte progress.
                Pinned to the album page it started on — swiping away hides it
                (the download keeps running); swiping back shows it again. ── */}
            {viewerDownload.active
              && (viewerDownload.forIndex == null || viewerDownload.forIndex === localMediaViewer.albumIndex) && (
              <View
                pointerEvents="box-none"
                style={{
                  position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
                  alignItems: 'center', justifyContent: 'center', zIndex: 25,
                }}
              >
                <View style={{
                  backgroundColor: 'rgba(0,0,0,0.65)', borderRadius: 16,
                  paddingHorizontal: 22, paddingVertical: 18,
                  alignItems: 'center', gap: 10,
                }}>
                  {/* ✕ in the ring aborts the fetch and deletes the partial file */}
                  <UploadRing
                    percent={Math.max(2, viewerDownload.progress * 100)}
                    size={52}
                    onCancel={() => viewerDownloadCancelRef.current?.()}
                  />
                  <Text style={{ color: '#fff', fontSize: 12, fontFamily: 'Roboto-Medium' }}>
                    Downloading…
                  </Text>
                </View>
              </View>
            )}

            {/* ── Saved toast ── */}
            {viewerSavedToast && (
              <View style={{
                position: 'absolute', bottom: 30, alignSelf: 'center', zIndex: 30,
                backgroundColor: 'rgba(0,0,0,0.75)', borderRadius: 20,
                paddingHorizontal: 18, paddingVertical: 10,
                flexDirection: 'row', alignItems: 'center', gap: 8,
              }}>
                <Ionicons name="checkmark-circle" size={18} color={theme.colors.themeColor} />
                <Text style={{ color: '#fff', fontSize: 13, fontFamily: 'Roboto-Medium' }}>Saved</Text>
              </View>
            )}

          </View>
        </Modal>

        {/* Contact detail modal — WhatsApp style */}
        <Modal visible={contactViewer.visible} transparent animationType="slide" onRequestClose={() => setContactViewer({ visible: false, data: null })}>
          <ContactDetailSheet
            data={contactViewer.data}
            theme={theme}
            isDarkMode={isDarkMode}
            onClose={() => setContactViewer({ visible: false, data: null })}
            onMessageContact={(userId, name, profilePicture) => {
              setContactViewer({ visible: false, data: null });
              navigation.navigate('ChatScreen', {
                user: { _id: userId, userId, id: userId, name, fullName: name, profilePicture: profilePicture || '' },
                chatId: null,
                hasExistingChat: false,
              });
            }}
          />
        </Modal>
      {/* Long-press action popover — quick-reaction pill over an action card,
          anchored to the pressed row. Rendered ONCE here, not per message. */}
      <MenuPopover
        visible={!!menuFor}
        onClose={closeMessageMenu}
        items={menuActions}
        anchor={menuAnchor}
      >
        {menuCaps?.canReact && (
          <ReactionPicker
            visible
            isMyMessage={!!menuFor?.isMyMessage}
            isDarkMode={isDarkMode}
            themeColor={theme.colors.themeColor}
            currentReactions={menuFor?.msg?.reactions}
            currentUserId={currentUserId}
            // The wrapper is pill-width, so the pill pins to the same side the
            // card does instead of drifting to the opposite edge.
            style={{ alignSelf: menuFor?.isMyMessage ? 'flex-end' : 'flex-start', marginBottom: 8 }}
            onSelect={(emoji) => {
              if (menuFor?.key) toggleReaction(menuFor.key, emoji);
              closeMessageMenu();
            }}
            onClose={closeMessageMenu}
            // Hoist the full emoji sheet out of this Modal — see below.
            fullKeyboardVisible={false}
            onOpenFullKeyboard={() => {
              const target = menuFor?.key || null;
              closeMessageMenu();
              setFullEmojiFor(target);
            }}
            onCloseFullKeyboard={() => {}}
          />
        )}
      </MenuPopover>

      {/* Full emoji keyboard for a reaction. Lives at the screen root because
          the "+" that opens it sits inside MenuPopover's Modal, and a Modal
          inside a Modal is unreliable on Android. */}
      <ReactionPicker
        visible={false}
        fullKeyboardVisible={!!fullEmojiFor}
        onCloseFullKeyboard={() => setFullEmojiFor(null)}
        isDarkMode={isDarkMode}
        themeColor={theme.colors.themeColor}
        currentUserId={currentUserId}
        onSelect={(emoji) => {
          if (fullEmojiFor) toggleReaction(fullEmojiFor, emoji);
          setFullEmojiFor(null);
        }}
      />

      {/* Reaction Detail Sheet — shows who reacted */}
      <ReactionDetailSheet
        visible={reactionDetailModal.visible}
        reactions={reactionDetailModal.reactions}
        selectedEmoji={reactionDetailModal.selectedEmoji}
        messageId={reactionDetailModal.messageId}
        onClose={() => setReactionDetailModal({ visible: false, reactions: null, selectedEmoji: null, messageId: null })}
        onRemoveReaction={(emoji) => {
          if (reactionDetailModal.messageId) {
            removeReaction(reactionDetailModal.messageId, emoji);
            setReactionDetailModal({ visible: false, reactions: null, selectedEmoji: null, messageId: null });
          }
        }}
        currentUserId={currentUserId}
        isDarkMode={isDarkMode}
        themeColor={theme.colors.themeColor}
        primaryTextColor={theme.colors.primaryTextColor}
        placeholderColor={theme.colors.placeHolderTextColor}
        getReactionUserName={getReactionUserName}
        groupMembersMap={groupMembersMap}
        peerUser={chatData?.peerUser}
        fetchReactionList={fetchReactionList}
      />

      {/* Report Modal */}
      <ReportBottomSheet
        visible={reportModalVisible}
        onClose={() => setReportModalVisible(false)}
        onSuccess={() => clearSelectedMessages()}
        payload={reportPayload}
        analytics={reportAnalytics}
      />

      {/* Schedule Time Picker is rendered inside ChatInputBar */}
      </Reanimated.View>

      {/* A SIBLING of the padded view, never a child: inside it, the padding
          the sheet causes would shrink its own container and it would chase
          itself up the screen. */}
      <AttachmentSheet
        visible={showMediaOptions}
        containerHeight={screenHeight}
        liftSV={attachLift}
        onClose={closeMediaOptions}
        onSelectOption={handleMediaOptionSelect}
        onSendMedia={handleSheetSendMedia}
        onOpenSystemPicker={handleSheetOpenSystemPicker}
      />
      <StatusUnavailableModal
        visible={Boolean(mediaUnavailable)}
        onClose={() => setMediaUnavailable(false)}
        title={mediaUnavailable?.reason === 'server-unavailable'
          ? 'File unavailable'
          : "Couldn't download"}
        message={mediaUnavailable?.reason === 'server-unavailable'
          ? `${unavailableReasonText(mediaUnavailable?.unavailableReason)}. Please ask that it be resent to you.`
          : "Can't download. Please ask that it be resent to you."}
        theme={theme}
        isDarkMode={isDarkMode}
      />
      <StatusUnavailableModal
        visible={Boolean(statusUnavailable)}
        onClose={() => setStatusUnavailable(null)}
        expired={statusUnavailable?.expired !== false}
        theme={theme}
        isDarkMode={isDarkMode}
      />
    </GestureHandlerRootView>
  );
}