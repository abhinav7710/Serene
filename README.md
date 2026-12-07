# Serene: calm, private chat (Android + Node + free MongoDB)

One-to-one, end-to-end encrypted, real-time chat. People find each other by **phone number** or by **scanning a QR code**, which saves them as a contact and verifies their encryption key in the same step.

```
Android app (Kotlin/Compose)  <--WSS-->  Node server (Express + ws)  <-->  MongoDB Atlas (free M0)
 encrypts / decrypts here                relays + stores ciphertext only      users, ciphertext messages
```

## What's new in Serene 2.0
**Look & feel**
- New name, logo and launcher icon (with Android 13 themed-icon support)
- Animated splash, smooth screen transitions, bouncy send button, pop-in messages
- 5 accent colours (Lagoon, Lavender, Blossom, Sunset, Forest), light / dark / system theme, 5 chat wallpapers, 3 text sizes, with a live preview in Settings
- Gradient bubbles, grouped messages, date separators, big emoji-only messages, tappable links, animated typing dots

**Chat**
- Reply (swipe right on a message, or long-press), emoji reactions, edit, delete for me / for everyone, copy
- Read receipts (✓ sent, ✓✓ delivered, bright ✓✓ read), which can be switched off
- Disappearing messages per chat (1 hour / 24 hours / 7 days): both phones hide them and the server deletes the ciphertext
- Search inside a chat, emoji panel, "jump to latest" button, in-app banner for messages from other chats

**Chat list**
- Last message preview, time, tick status, unread badge, "typing…"
- Pin chats, mute banners, rename or remove a contact, clear a chat on this phone, search chats

**Privacy**
- Optional 4-digit PIN lock (salted PBKDF2, locks after 0 s / 30 s / 5 min away) and "hide in recent apps / block screenshots"
- Replies, reactions, edits, deletes and timers all travel *inside* the encrypted payload, so the server learns nothing new

## How the encryption works
- Each phone creates a P-256 key pair at sign-up. The private key is sealed with an Android Keystore key and never leaves the phone. Only the public key goes to the server.
- Two phones derive the same secret with ECDH, then HKDF-SHA256 turns it into an AES-256 key.
- Every message is AES-256-GCM with a fresh random IV. The server and MongoDB only ever see base64 ciphertext.
- Scanning a QR code carries the other person's public key directly from their phone, so a hacked or malicious server cannot swap keys. The app also shows a 30-digit **safety number** (same on both phones) and blocks sending if a contact's key changes until you re-scan.

## Upgrading from DuoChat
- **Redeploy the server** (the new `server.js` adds read receipts and message expiry). Old and new apps can still talk, but both people should update the app to see replies, reactions and edits properly.
- The Android app keeps the same internal app ID (`com.duochat.app`) and storage names on purpose, so installing Serene **over** DuoChat keeps your account, keys and contacts. Only the name, icon and look change.
- The database name stays `duochat` by default, so your existing users and messages carry over. (Set `DB_NAME` only if you want a fresh database.)
- If you deployed on Render as `duochat-server`, keep using that service. The new `serene-server` name only matters for brand-new deployments.

## 1. MongoDB Atlas (free)
1. Create a free account at mongodb.com/atlas, then create a **free M0** cluster.
2. *Database Access*: add a user (username + password).
3. *Network Access*: add `0.0.0.0/0` (free hosts use changing IPs; data is encrypted and the DB user is password-protected).
4. *Connect → Drivers*: copy the `mongodb+srv://...` string and put your password in it.

## 2. Server
Local test:
```bash
cd server
cp .env.example .env      # paste your MONGODB_URI
npm install
npm run dev               # needs Node 20.6+
```
Free hosting (Render): push this folder to GitHub, create a **Web Service** with root directory `server`, build `npm install`, start `npm start`, and add the env var `MONGODB_URI`. (`render.yaml` does this for you as a Blueprint.) You get a URL like `https://serene-server.onrender.com`.
Free instances sleep after ~15 min idle, so the first connection after a break can take 30-60 s.

Optional `MESSAGE_TTL_DAYS` auto-deletes stored ciphertext so the free 512 MB never fills.

## 3. Android app
1. Open the `android` folder in Android Studio and let Gradle sync.
2. Set your server URL: edit `DEFAULT_SERVER_URL` in `app/build.gradle.kts`, **or** just type it under *Connection settings* on the sign-up screen.
3. Run on two phones (or two emulators with Google Play images, which the QR scanner needs).
   - Emulator to a server on your PC: use `http://10.0.2.2:3000`.

## Using it
1. Each person signs up with name + phone number.
2. **New chat**: *Scan their QR code* (best), or *Enter phone number* (they must have signed up). Open **My QR** to show yours.
3. Tap a contact and chat. Long-press a message for reactions, reply, edit and delete. Swipe a message right to reply. Long-press a chat in the list to pin, mute, rename or clear it.
4. Settings (gear icon) has themes, privacy options and account deletion.

## Limits
- **No SMS verification.** There is no free SMS gateway, so a number is claimed first-come. QR scanning is what proves who someone is. For real ownership checks, add Firebase Phone Auth or Twilio Verify to `/register`.
- **Real-time only while the app is open.** Messages sent while you're away wait on the server and arrive when you return. Background push notifications would need Firebase Cloud Messaging.
- **No forward secrecy** (long-term keys, no ratchet) and **one device per account**.
- The server can see *metadata* (who messages whom, when, and a disappearing message's expiry time), not content.
- **Disappearing messages** are hidden by both apps and deleted by the server shortly after expiry, but nothing can stop someone from screenshotting or photographing the screen.
- **Forgot the PIN?** It can't be recovered. Delete the app's data (or reinstall) and sign up again.
- **Reinstalling:** use *Delete my account* in Settings first. If you can't, delete that number's document from the `users` collection in Atlas.
- Chat history lives on the server as ciphertext; a reinstall that creates a new key can't read old messages.

## Layout
```
server/   server.js, package.json, .env.example
android/  Gradle project (app/src/main/java/com/serene/app):
            Crypto, Envelope (message formats), ChatViewModel, ChatSocket, Store
            Theme, Components, Screens (shell/home/sign-up/lock), ChatScreen, SettingsScreen
```
