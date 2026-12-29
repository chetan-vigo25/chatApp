import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
} from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { toSecureMediaUri } from '../utils/mediaService';
import { statusServices } from '../Redux/Services/Status/Status.Services';
import { cachedImageSource } from '../utils/imageSource';
import { useLocalStatusThumb, saveStatusThumb } from '../services/statusThumbStore';
import { resolveStatusPreviewKind, statusFileLabel } from '../utils/statusContent';
import { outgoingPaletteFor, sentBubbleBgFor, withAlpha } from '../contexts/ThemeContext';

// Step 24 — per-type look of the card (label, inline glyph, box glyph).
const KIND_UI = {
  image:    { label: 'Photo status',    icon: 'camera' },
  gif:      { label: 'GIF status',      icon: 'images' },
  video:    { label: 'Video status',    icon: 'videocam' },
  audio:    { label: 'Audio status',    icon: 'mic',           box: 'mic' },
  document: { label: 'Document status', icon: 'document-text', box: 'document-text' },
  link:     { label: 'Link',            icon: 'link' },
  text:     { label: 'Text status',     icon: null },
  unknown:  { label: 'Status',          icon: 'ellipsis-horizontal-circle', box: 'ellipsis-horizontal' },
};

// statusId → { mediaUrl, thumbnailUrl } | null. Messages persisted before the
// backend stored preview keys have NULL preview URLs in SQLite forever — this
// one-shot per-status heal fetches the LIVE status and borrows its fresh
// signed URLs so old bubbles get their thumbnail back. Module-level so a chat
// with many replies to the same status fetches once, not per bubble.
const healedUrlCache = new Map();

/**
 * StatusReplyPreview
 * ──────────────────
 * Compact quote card rendered above a chat bubble when the message was sent
 * as a reply to (or share of) a Status. Visual grammar matches the existing
 * ReplyBubble (4px accent stripe + tinted overlay + 13px semibold header +
 * muted 13px body) so the two read as siblings inside the same bubble.
 *
 * WhatsApp-specific touches:
 *  • Tiny reply-arrow glyph beside the header
 *  • Right-aligned 48×48 thumbnail (4px radius) flush to the card edge
 *  • Play badge overlay for video statuses
 *  • Colored swatch with the first letter for text-only statuses
 *  • Inline camera / video glyph in the subtitle for media types
 */

// Accent palette mirrors ReplyBubble — green for self, soft blue-violet for
// others. Status replies always read as "green-ish" in WhatsApp because the
// brand colour is the visual anchor for the Status feature.
const SELF_ACCENT  = '#03b0a2';
const OTHER_ACCENT = '#53BDEB'; // WhatsApp's secondary accent (light teal)

const StatusReplyPreview = React.memo(function StatusReplyPreview({
  statusRef,
  statusPreview,
  isMyMessage,
  isOwnStatus,
  chatColor,
  theme,
  isDarkMode = false,
  onPress,
}) {
  // Hooks run unconditionally (before any early return) — React rule.
  const statusId  = statusRef ? String(statusRef) : null;
  const info      = resolveStatusPreviewKind(statusPreview);
  const kind      = info.kind;
  const ui        = KIND_UI[kind] || KIND_UI.unknown;
  const isVideo   = kind === 'video';
  const isGif     = kind === 'gif';
  // Picture kinds own the thumbnail box; everything else gets a glyph swatch.
  const isVisual  = kind === 'image' || isGif || isVideo;

  const storedThumb = statusPreview ? info.thumbUrl : null;

  const [healed, setHealed] = useState(
    statusId ? (healedUrlCache.get(statusId) || null) : null
  );
  // Durable on-device copy (services/statusThumbStore) — survives the 1h link
  // expiry and the 24h status expiry, like WhatsApp's embedded thumbnail.
  const localThumb = useLocalStatusThumb(statusId);
  // The stored presigned link failed to load (expired) → heal once from the
  // live status if it still exists, else fall back to the type icon.
  const [storedFailed, setStoredFailed] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);

  useEffect(() => {
    // Media previews with NO stored URL, or whose stored URL expired.
    if (!statusId || (storedThumb && !storedFailed) || !isVisual) return;
    if (healedUrlCache.has(statusId)) {
      setHealed(healedUrlCache.get(statusId) || null);
      return;
    }
    let alive = true;
    (async () => {
      try {
        const resp = await statusServices.getStatusById(statusId);
        const live = resp?.data?.status || resp?.data;
        const item = live?.mediaItems?.[0] || null;
        const urls = (item && (item.thumbnailUrl || item.mediaUrl))
          ? {
              mediaUrl:     item.mediaUrl || null,
              thumbnailUrl: item.thumbnailUrl || item.mediaUrl || null,
            }
          : null;
        // Cache even the null result — an expired/deleted status shouldn't be
        // re-fetched on every list render.
        healedUrlCache.set(statusId, urls);
        if (alive) setHealed(urls);
      } catch {
        healedUrlCache.set(statusId, null);
      }
    })();
    return () => { alive = false; };
  }, [statusId, storedThumb, storedFailed, isVisual]);

  if (!statusRef || !statusPreview) return null;

  const remoteThumb = toSecureMediaUri(
    (storedFailed ? null : storedThumb) || healed?.thumbnailUrl,
  ) || null;
  const thumb = localThumb || remoteThumb;

  // Accent colour: green when the bubble is mine, light-teal otherwise.
  // chatColor is honoured if the user has customised the theme.
  // Inside MY bubble the colours come from the bubble's own contrast-checked
  // palette (same as ReplyBubble): chatColor IS the bubble colour, so using it
  // here made the header and the bar vanish into the bubble.
  const out = isMyMessage ? outgoingPaletteFor(sentBubbleBgFor(chatColor || SELF_ACCENT, theme), theme) : null;
  const accent = isMyMessage ? (out?.link || '#ffffff') : OTHER_ACCENT;

  // Card background — sits one layer "deeper" than the bubble so the quote
  // feels recessed. The numeric values mirror ReplyBubble exactly so both
  // cards have the same visual weight when stacked.
  // Same fix as ReplyBubble: `theme.colors.isDark` is not a real token, so
  // this card used to render its light-mode wash inside a dark bubble.
  const isDark = isDarkMode;
  const cardBg = isMyMessage
    ? (out?.text ? withAlpha(out.text, 0.10) : 'rgba(0,0,0,0.13)')
    : (isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.045)');

  // Subtitle palette
  const subtitleColor = isMyMessage
    ? (out?.text ? withAlpha(out.text, 0.82) : 'rgba(255,255,255,0.82)')
    : (theme?.colors?.secondaryTextColor
        || theme?.colors?.placeHolderTextColor
        || '#667781');

  // Subtitle text — WhatsApp shows the caption when present, otherwise a
  // typed label ("Photo" / "Video" / "Text status").
  const subtitleText = (statusPreview.text && String(statusPreview.text).trim())
    || (kind === 'document' && info.fileName)
    || ui.label;

  // First glyph for text statuses — WhatsApp shows a capitalised initial on
  // the swatch, falling back to a quote mark when the body is empty.
  const swatchLetter = (() => {
    const t = (statusPreview.text || '').trim();
    if (!t) return '“';
    return t.charAt(0).toUpperCase();
  })();

  // Inline icon shown before the subtitle for media types — WhatsApp pattern.
  const inlineIcon = ui.icon
    ? <Ionicons name={ui.icon} size={12} color={subtitleColor} style={styles.inlineIcon} />
    : null;

  return (
    <TouchableOpacity
      onPress={() => onPress?.(
        statusRef,
        // Hand the healed URLs onward so the viewer's snapshot fallback can
        // render media even when its own live fetch fails.
        healed
          ? {
              ...statusPreview,
              mediaUrl:     statusPreview.mediaUrl || healed.mediaUrl,
              thumbnailUrl: storedThumb || healed.thumbnailUrl,
            }
          : statusPreview,
      )}
      activeOpacity={0.72}
      style={[styles.container, { backgroundColor: cardBg }]}
    >
      {/* 4px vertical accent — same width/rule as ReplyBubble */}
      <View style={[styles.accentBar, { backgroundColor: accent }]} />

      {/* Body */}
      <View style={styles.body}>
        <View style={styles.headerRow}>
          <Ionicons
            name="arrow-undo"
            size={11}
            color={accent}
            style={styles.headerIcon}
          />
          <Text
            style={[styles.headerText, { color: accent }]}
            numberOfLines={1}
          >
            {isOwnStatus
              ? 'Your status'
              : statusPreview.ownerName
                ? `${statusPreview.ownerName}’s status`
                : 'Status'}
          </Text>
        </View>

        <View style={styles.subtitleRow}>
          {inlineIcon}
          <Text
            style={[styles.subtitle, { color: subtitleColor }]}
            numberOfLines={1}
          >
            {subtitleText}
          </Text>
        </View>
      </View>

      {/* Thumbnail */}
      <View style={styles.thumbWrap}>
        {isVisual && thumb && !thumbFailed ? (
          <>
            <Image
              source={localThumb ? { uri: localThumb } : cachedImageSource(remoteThumb)}
              style={styles.thumbImage}
              contentFit="cover"
              cachePolicy="memory-disk"
              onLoad={() => {
                // First successful paint → keep a copy for after expiry.
                if (!localThumb && remoteThumb && statusId) saveStatusThumb(statusId, remoteThumb);
              }}
              onError={() => {
                if (localThumb) return;
                if (remoteThumb && remoteThumb === toSecureMediaUri(storedThumb) && !storedFailed) {
                  setStoredFailed(true); // try a healed (fresh) link next
                } else {
                  setThumbFailed(true);
                }
              }}
            />
            {isVideo && (
              <View style={styles.playBadge}>
                <Ionicons name="play" size={12} color="#fff" />
              </View>
            )}
            {isGif && (
              <View style={styles.gifBadge}>
                <Text style={styles.gifBadgeText}>GIF</Text>
              </View>
            )}
          </>
        ) : isVisual ? (
          // Media whose picture is gone (link + status expired, never cached):
          // a type glyph instead of an empty gray box.
          <View style={[styles.textSwatch, { backgroundColor: isDark ? '#2a3942' : '#c9d3d8' }]}>
            <Ionicons name={isVideo ? 'videocam' : 'image'} size={20} color="#fff" />
          </View>
        ) : ui.box ? (
          // Audio / document / a type this app doesn't know: a glyph, never
          // the text-status letter swatch.
          <View style={[styles.textSwatch, { backgroundColor: kind === 'audio' ? '#e0794b' : kind === 'document' ? '#5b7cfa' : (isDark ? '#2a3942' : '#8696a0') }]}>
            <Ionicons name={ui.box} size={20} color="#fff" />
            {kind === 'document' ? (
              <Text style={styles.docExt} numberOfLines={1}>{statusFileLabel(info.fileName, info.mimeType)}</Text>
            ) : null}
          </View>
        ) : (
          // Text / link status — render a coloured swatch with the first
          // letter of the caption, mirroring WhatsApp's text-status card.
          <View
            style={[
              styles.textSwatch,
              { backgroundColor: statusPreview.backgroundColor || '#026158' },
            ]}
          >
            <Text style={styles.textSwatchGlyph} numberOfLines={1}>
              {swatchLetter}
            </Text>
          </View>
        )}
      </View>
    </TouchableOpacity>
  );
});

const THUMB_SIZE = 44;

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderRadius: 7.5,
    marginBottom: 4,
    marginTop: 1,
    overflow: 'hidden',
    minWidth: 190,
    maxWidth: 280,
    minHeight: THUMB_SIZE + 8,
  },
  accentBar: {
    width: 4,
    alignSelf: 'stretch',
  },
  body: {
    flex: 1,
    paddingVertical: 6,
    paddingHorizontal: 9,
    paddingRight: 8,
    justifyContent: 'center',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 2,
  },
  headerIcon: {
    marginRight: 4,
    marginTop: 1,
  },
  headerText: {
    fontSize: 13,
    fontFamily: 'Roboto-SemiBold',
    fontWeight: '600',
    letterSpacing: 0.1,
    flexShrink: 1,
  },
  subtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  inlineIcon: {
    marginRight: 4,
  },
  subtitle: {
    fontSize: 13,
    fontFamily: 'Roboto-Regular',
    lineHeight: 17,
    flexShrink: 1,
  },
  thumbWrap: {
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    borderRadius: 4,
    marginVertical: 4,
    marginRight: 4,
    overflow: 'hidden',
    backgroundColor: 'rgba(0,0,0,0.06)',
    alignSelf: 'center',
  },
  thumbImage: {
    width: '100%',
    height: '100%',
  },
  playBadge: {
    position: 'absolute',
    top: 0, left: 0, right: 0, bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.32)',
  },
  gifBadge: {
    position: 'absolute', left: 3, bottom: 3,
    paddingHorizontal: 3, borderRadius: 3,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  gifBadgeText: { color: '#fff', fontSize: 8, fontFamily: 'Roboto-SemiBold', fontWeight: '700' },
  docExt: { color: '#fff', fontSize: 8, fontFamily: 'Roboto-SemiBold', marginTop: 1 },
  textSwatch: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  textSwatchGlyph: {
    color: '#FFFFFF',
    fontSize: 20,
    fontFamily: 'Roboto-SemiBold',
    fontWeight: '600',
    lineHeight: 22,
  },
});

export default StatusReplyPreview;
