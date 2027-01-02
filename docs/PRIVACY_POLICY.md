# Privacy Policy for RedNote Manager

*Last updated: January 1, 2027*

RedNote Manager ("the Extension") is committed to protecting your privacy. This Privacy Policy explains our practices regarding data collection and usage.

## 1. Data Collection and Usage
- **No Personal Data Collected:** The Extension does NOT collect, transmit, or sell your personal identification, login credentials, passwords, or personal browsing history to any developer or third-party server.
- **Local Browser Storage:** The Extension stores preferences, processed note IDs, AI classifications, and the label list in `chrome.storage.local` on your device.
- **Collection reminders:** The reminder setting and timestamps for installation or upgrade, last use, and last reminder stay in local extension storage. The most recent profile path, collection count and observation time are cached locally for account matching. Home and search reminders only use counts observed within 24 hours. Turning off reminders clears this cache. Clicking through to your collection creates a one-time, tab-specific request in extension session storage valid for 30 seconds. Resume progress stays in page memory. You can turn reminders off in Settings.
- **Direct Communication with Xiaohongshu:** Operations such as reading note cards and uncollecting/unliking are performed directly between your browser and Xiaohongshu servers (`xiaohongshu.com` / `rednote.com`) using your existing browser session. No middleman server is used.
- **Optional AI categorization:** You choose DeepSeek, Qwen (Alibaba Cloud Model Studio), SiliconFlow, OpenAI, or a custom HTTPS endpoint. The extension sends your API key directly to the selected service for authentication. Connection tests send a synthetic example only. Label generation sends sampled note titles and existing labels. Classification sends note IDs, titles, author names and label names. The service processes this data under its own privacy policy. Only configure endpoints you trust.
- **AI settings:** Model and endpoint preferences and the DeepSeek key are stored in local extension storage. Other keys are stored in `chrome.storage.session` and cleared on browser restart or extension reload. You can remove a key in AI settings independently of your cached labels.

## 2. Permissions Justification
- `storage`: Used to save settings, preferences, and processed note IDs locally on your computer.
- `sidePanel`: Used to display the management dashboard and search filters inside Chrome's native side panel.
- `https://*.xiaohongshu.com/*` & `https://*.rednote.com/*`: Required to read note elements on your profile page and execute uncollect/unlike actions that you confirm.
- `https://api.deepseek.com/*`: Required to request AI note categorization when you configure a DeepSeek API key.
- Optional `https://*/*`: Supports user-defined HTTPS services. The extension requests access only to the chosen service host when you enable or test it. Chrome site access settings let you revoke that permission.

## 3. Third-Party Sharing
The Extension does not share, transfer, or sell your data to any third parties for advertising or tracking purposes.

## 4. Changes to This Policy
We may update this Privacy Policy from time to time. Any changes will be posted in the Extension's public repository.

## 5. Contact
If you have any questions about this Privacy Policy, please open an issue in the project's repository.
