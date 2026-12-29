// Open a saved file (document) with another app — the same way the chat does
// (ChatScreen openDocumentWithChooser): Android ACTION_VIEW on a content://
// uri, iOS Quick Look through the share sheet. The file is first presented
// under its ORIGINAL name (the cache names files by mediaId).
import { Alert, Linking, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as IntentLauncher from 'expo-intent-launcher';

const withOriginalName = async (uri, fileName) => {
  try {
    const original = String(fileName || '').trim();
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

export const openLocalDocument = async (localUri, { mimeType, fileName } = {}) => {
  if (!localUri) return false;
  const mime = mimeType || 'application/octet-stream';
  const uri = await withOriginalName(localUri, fileName);
  if (Platform.OS === 'android') {
    try {
      let contentUri = uri;
      if (uri.startsWith('file://') && FileSystem.getContentUriAsync) {
        contentUri = await FileSystem.getContentUriAsync(uri);
      }
      await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
        data: contentUri,
        flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
        type: mime,
      });
      return true;
    } catch {
      try {
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(uri, { mimeType: mime, UTI: mime, dialogTitle: 'Open with' });
          return true;
        }
      } catch { /* fall through */ }
      Alert.alert('No app found', 'No app found to open this document. Please install a compatible viewer.');
      return false;
    }
  }
  try {
    if (await Sharing.isAvailableAsync()) {
      await Sharing.shareAsync(uri, { mimeType: mime, dialogTitle: 'Open' });
      return true;
    }
  } catch { /* fall through */ }
  try {
    await Linking.openURL(uri);
    return true;
  } catch {
    Alert.alert('No app found', 'No app found to open this document.');
    return false;
  }
};

export default { openLocalDocument };
