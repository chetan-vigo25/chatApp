import React, { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { NavigationContainer } from "@react-navigation/native";
import { createStackNavigator, CardStyleInterpolators } from "@react-navigation/stack";
import { SafeAreaView } from "react-native-safe-area-context";
import { navigationRef, updateNavigationSnapshot, subscribeNavigationSnapshot } from "../Redux/Services/navigationService";

import Splash from "../screens/Splash";
import { PermissionsGate } from "../features/permissions";
import UserAgree from "../screens/UserAgree";
import Login from "../screens/Login";
import LoginEmail from "../screens/LoginEmail";
import SignupUsername from "../screens/SignupUsername";
import ForgotPasswordUsername from "../screens/ForgotPasswordUsername";
import LocationPicker from "../screens/chats/LocationPicker";
import LiveLocationMap from "../screens/chats/LiveLocationMap";
import CallLocationConsent from "../screens/CallLocationConsent";
import AccountRecovery from "../screens/profiles/AccountRecovery";
import Otp from "../screens/Otp";
import AccountStatus from "../screens/AccountStatus";
// Step 29: the ChatScreen route goes through the chat-lock gate (one check
// in front of every way into a conversation).
import ChatLockGate from "../screens/chats/ChatLockGate";
import Test from "../screens/Test";
import Term from "../screens/Term";
import Privacy from "../screens/Privacy";
import NoInternet from "../screens/NoInternet";
import { LinkedDevicesScreen, QRScannerScreen } from "../features/device-linking";
import { ContactQRScreen } from "../features/contact-qr";
import DeviceLinkSuccess from "../screens/ActiveDevice/SuccessScreen";
import LinkDevice from "../screens/ActiveDevice/LinkDevice";
import EditProfile from "../screens/profiles/EditProfile";
import PersonalInfoEdit from "../screens/profiles/PersonalInfoEdit";
import UsernameEdit from "../screens/profiles/UsernameEdit";
import UserB from "../screens/profiles/UserB";
import ChannelInfo from "../screens/chats/ChannelInfo";
import ChatColorTheme from "../screens/chats/ChatColorTheme";
import ChatPrivacy from "../screens/profiles/ChatPrivacy";
import PrivacyAccount from "../screens/profiles/PrivacyAccount";
import BlockedContacts from "../screens/profiles/BlockedContacts";
import DeleteAccount from "../screens/profiles/DeleteAccount";
import HelpSupport from "../screens/support/HelpSupport";
import SupportFaqs from "../screens/support/SupportFaqs";
import CreateTicket from "../screens/support/CreateTicket";
import MyTickets from "../screens/support/MyTickets";
import TicketChat from "../screens/support/TicketChat";
import MyReports from "../screens/profiles/MyReports";
import DeletedChatsPassword from "../screens/profiles/DeletedChatsPassword";
import TwoStepPassword from "../screens/profiles/TwoStepPassword";
import DeletedChatsSelector from "../screens/profiles/DeletedChatsSelector";
import ChatMedia from "../screens/chats/ChatMedia";
import AddNewContact from "../screens/chats/AddNewContact";
import ArchivedChats from "../screens/chats/ArchivedChats";
import LockedChats from "../screens/chats/LockedChats";
import ChatLockSettings from "../screens/chats/ChatLockSettings";
import StatusScreen from "../screens/presence/StatusScreen";
import ContactsPresenceScreen from "../screens/presence/ContactsPresenceScreen";
import SessionsScreen from "../screens/presence/SessionsScreen";
import PrivacySettingsScreen from "../screens/presence/PrivacySettingsScreen";
import CreateGroup from "../screens/group/CreateGroup";
import GroupInfo from "../screens/group/GroupInfo";
import EditGroup from "../screens/group/EditGroup";
import AddGroupMembers from "../screens/group/AddGroupMembers";
import ForwardMessageScreen from "../screens/chats/ForwardMessageScreen";
import MessageInfoScreen from "../screens/chats/MessageInfoScreen";
import SyncScreen from "../screens/SyncScreen";
import StatusListScreen from "../screens/status/StatusList";
import StatusCreateScreen from "../screens/status/StatusCreate";
import StatusCustomiseScreen from "../screens/status/StatusCustomise";
import StatusPreviewScreen from "../screens/status/StatusPreview";
import StatusViewerScreen from "../screens/status/StatusViewer";
import CallDetailScreen from "../screens/calls/CallDetailScreen";
import NewCallScreen from "../screens/calls/NewCallScreen";
import ShareInboxScreen from "../screens/chats/ShareInboxScreen";
import ChooseLanguage from "../screens/profiles/ChooseLanguage";
import StorageDataSettings from "../screens/profiles/StorageDataSettings";
import ChatAutoDownload from "../screens/profiles/ChatAutoDownload";
import ChatMediaGallery from "../screens/chats/ChatMediaGallery";
import ShareIntentGate from "../share/ShareIntentGate";

import BottomTabNavigator from "./BottomTabNavigator";

import { useTheme } from "../contexts/ThemeContext";

const Stack = createStackNavigator();

// Full-bleed screens that lay out their own safe-area insets. The root
// SafeAreaView must not pad them too: its padding strip is painted with the
// theme background, so the status viewer got a white band behind its
// light-content status bar (time/battery invisible) and a doubled top inset.
const FULL_BLEED_ROUTES = new Set(["StatusViewer"]);
const ALL_EDGES = ["top", "right", "bottom", "left"];
const NO_EDGES = [];

export default function RootNavigator() {
  const { theme, isDarkMode } = useTheme();
  const [fullBleed, setFullBleed] = useState(false);
  useEffect(() => subscribeNavigationSnapshot((route) => {
    setFullBleed(FULL_BLEED_ROUTES.has(route?.name));
  }), []);

  return (
    <SafeAreaView
      edges={fullBleed ? NO_EDGES : ALL_EDGES}
      style={{ flex: 1, backgroundColor: fullBleed ? "#000000" : theme.colors.background }}
    >
      <NavigationContainer
        ref={navigationRef}
        onReady={updateNavigationSnapshot}
        onStateChange={updateNavigationSnapshot}
        theme={{
          dark: isDarkMode,
          colors: {
            primary: theme.colors.themeColor,
            background: theme.colors.background,
            card: theme.colors.surface,
            text: theme.colors.primaryTextColor,
            border: theme.colors.border,
            notification: theme.colors.themeColor,
          },
          // React Navigation 7 requires `fonts` on custom themes — header/label
          // components read theme.fonts.* and crash/fall back without it.
          fonts: {
            regular: { fontFamily: theme.fonts.regular, fontWeight: '400' },
            medium: { fontFamily: theme.fonts.medium, fontWeight: '500' },
            bold: { fontFamily: theme.fonts.bold, fontWeight: '700' },
            heavy: { fontFamily: theme.fonts.bold, fontWeight: '800' },
          },
        }}
      >
        <Stack.Navigator
          screenOptions={{
            headerShown: false,
            cardStyle: { backgroundColor: theme.colors.background },
            gestureEnabled: Platform.OS === 'ios',
            gestureResponseDistance: 50,
            // Instant, lightweight transitions — no heavy spring/slide
            animationEnabled: true,
            cardStyleInterpolator: CardStyleInterpolators.forFadeFromCenter,
            transitionSpec: {
              open: { animation: 'timing', config: { duration: 150 } },
              close: { animation: 'timing', config: { duration: 120 } },
            },
            // Detach inactive screens to free memory
            detachPreviousScreen: true,
            // Freeze the React tree of screens that are not focused (e.g. the chat
            // list under an open chat) so they stop re-rendering on every store
            // update while hidden; they catch up with the latest state on return.
            freezeOnBlur: true,
          }}
          initialRouteName="Splash"
        >
          <Stack.Screen name="Splash" component={Splash} />
          {/* One-time startup permission step, entered from Splash only. It fires the
              native OS permission dialogs directly (no custom UI) and then resets on
              to the real destination. Gestures off: the stack is reset onto it. */}
          <Stack.Screen name="Permissions" component={PermissionsGate} options={{ gestureEnabled: false }} />
          <Stack.Screen name="UserAgree" component={UserAgree} />
          <Stack.Screen name="Login" component={Login} />
          <Stack.Screen name="LoginEmail" component={LoginEmail} />
          <Stack.Screen name="SignupUsername" component={SignupUsername} />
          <Stack.Screen name="ForgotPasswordUsername" component={ForgotPasswordUsername} />
          <Stack.Screen name="Otp" component={Otp} />
          <Stack.Screen name="AccountStatus" component={AccountStatus} options={{ gestureEnabled: false }} />
          <Stack.Screen name="SyncScreen" component={SyncScreen} />
          <Stack.Screen name="ChatList" component={BottomTabNavigator} />
          {/* Chat opens with a WhatsApp-style SLIDE, not the stack's cross-fade:
              the fade showed the chat list and the thread half-transparent on top
              of each other for the whole 150 ms, which read as a flicker —
              loudest on image-heavy threads (business catalogues). The slide
              brings in an opaque card, so nothing blends. */}
          <Stack.Screen
            name="ChatScreen"
            component={ChatLockGate}
            options={{
              cardStyleInterpolator: CardStyleInterpolators.forHorizontalIOS,
              transitionSpec: {
                open: { animation: 'timing', config: { duration: 200 } },
                close: { animation: 'timing', config: { duration: 180 } },
              },
            }}
          />
          <Stack.Screen name="LocationPicker" component={LocationPicker} />
          <Stack.Screen name="LiveLocationMap" component={LiveLocationMap} />
          <Stack.Screen name="CallLocationConsent" component={CallLocationConsent} />
          <Stack.Screen name="NoInternet" component={NoInternet} />
          <Stack.Screen name="LinkDevice" component={LinkedDevicesScreen} />
          <Stack.Screen name="QRScanner" component={QRScannerScreen} />
          {/* One two-tab "QR code" screen (My code | Scan code). MyQR opens on
              My code (chat-list + Settings); ContactQRScanner opens on Scan. */}
          <Stack.Screen name="MyQR" component={ContactQRScreen} />
          <Stack.Screen name="ContactQRScanner" component={ContactQRScreen} initialParams={{ initialTab: 'scan' }} />
          <Stack.Screen name="DeviceLinkSuccess" component={DeviceLinkSuccess} />
          <Stack.Screen name="Test" component={Test} />
          <Stack.Screen name="Privacy" component={Privacy} />
          <Stack.Screen name="Term" component={Term} />
          <Stack.Screen name="EditProfile" component={EditProfile} />
          <Stack.Screen name="PersonalInfoEdit" component={PersonalInfoEdit} />
          <Stack.Screen name="UsernameEdit" component={UsernameEdit} />
          <Stack.Screen name="UserB" component={UserB} />
          <Stack.Screen name="ChannelInfo" component={ChannelInfo} />
          <Stack.Screen name="ChatColorTheme" component={ChatColorTheme} />
          <Stack.Screen name="ChatPrivacy" component={ChatPrivacy} />
          <Stack.Screen name="ChooseLanguage" component={ChooseLanguage} />
          <Stack.Screen name="StorageDataSettings" component={StorageDataSettings} />
          <Stack.Screen name="ChatAutoDownload" component={ChatAutoDownload} />
          <Stack.Screen name="ChatMediaGallery" component={ChatMediaGallery} />
          <Stack.Screen name="PrivacyAccount" component={PrivacyAccount} />
          <Stack.Screen name="AccountRecovery" component={AccountRecovery} />
          <Stack.Screen name="BlockedContacts" component={BlockedContacts} />
          <Stack.Screen name="DeleteAccount" component={DeleteAccount} />
          <Stack.Screen name="HelpSupport" component={HelpSupport} />
          <Stack.Screen name="SupportFaqs" component={SupportFaqs} />
          <Stack.Screen name="CreateTicket" component={CreateTicket} />
          <Stack.Screen name="MyTickets" component={MyTickets} />
          <Stack.Screen name="TicketChat" component={TicketChat} />
          <Stack.Screen name="MyReports" component={MyReports} />
          <Stack.Screen name="DeletedChatsPassword" component={DeletedChatsPassword} />
          <Stack.Screen name="TwoStepPassword" component={TwoStepPassword} />
          <Stack.Screen
            name="DeletedChatsSelector"
            component={DeletedChatsSelector}
            options={{ gestureEnabled: false }}
          />
          <Stack.Screen name="ArchivedChats" component={ArchivedChats} />
          <Stack.Screen name="LockedChats" component={LockedChats} />
          <Stack.Screen name="ChatLockSettings" component={ChatLockSettings} />
          <Stack.Screen name="AddNewContact" component={AddNewContact} />
          <Stack.Screen name="StatusScreen" component={StatusScreen} />
          <Stack.Screen name="ContactsPresenceScreen" component={ContactsPresenceScreen} />
          <Stack.Screen name="SessionsScreen" component={SessionsScreen} />
          <Stack.Screen name="PrivacySettingsScreen" component={PrivacySettingsScreen} />
          <Stack.Screen name="CreateGroup" component={CreateGroup} />
          <Stack.Screen name="GroupInfo" component={GroupInfo} />
          <Stack.Screen name="EditGroup" component={EditGroup} />
          <Stack.Screen name="AddGroupMembers" component={AddGroupMembers} />
          <Stack.Screen name="ForwardMessage" component={ForwardMessageScreen} />
          <Stack.Screen name="MessageInfo" component={MessageInfoScreen} />
          <Stack.Screen name="StatusListScreen" component={StatusListScreen} />
          <Stack.Screen
            name="StatusCreate"
            component={StatusCreateScreen}
            options={{
              // WhatsApp-style: slides up from the bottom as a sheet over the
              // Updates list, which stays visible behind the dimmed top strip.
              presentation: 'transparentModal',
              gestureEnabled: true,
              gestureDirection: 'vertical',
              cardOverlayEnabled: false,
              cardStyle: { backgroundColor: 'transparent' },
              // Keep the screen below (the Updates/Status tab) mounted and
              // visible behind the transparent sheet. The navigator default is
              // detachPreviousScreen:true, which would otherwise blank it to gray.
              detachPreviousScreen: false,
              cardStyleInterpolator: CardStyleInterpolators.forBottomSheetAndroid,
            }}
          />
          <Stack.Screen name="StatusCustomise" component={StatusCustomiseScreen} />
          <Stack.Screen name="StatusPreview"   component={StatusPreviewScreen} />
          <Stack.Screen name="StatusViewer"    component={StatusViewerScreen} options={{ gestureEnabled: false }} />
          <Stack.Screen name="CallDetail"      component={CallDetailScreen} />
          <Stack.Screen name="NewCall"         component={NewCallScreen} />
          {/* Chat picker shown when content is shared INTO the app from the OS
              share sheet. Routed to by ShareIntentGate (mounted below). */}
          <Stack.Screen name="ShareInbox"      component={ShareInboxScreen} options={{ gestureEnabled: false, animationEnabled: false }} />
        </Stack.Navigator>
        {/* Watches for an incoming OS share and routes it to ShareInbox. Renders
            nothing; must live inside NavigationContainer so navigationRef is ready. */}
        <ShareIntentGate />
      </NavigationContainer>
    </SafeAreaView>
  );
}