# Privacy Policy for RedNote Manager

*Last updated: November 4, 2026*

RedNote Manager ("the Extension") is committed to protecting your privacy. This Privacy Policy explains our practices regarding data collection and usage.

## 1. Data Collection and Usage
- **No Personal Data Collected:** The Extension does NOT collect, transmit, or sell your personal identification, login credentials, passwords, or personal browsing history to any developer or third-party server.
- **Local Browser Storage:** The Extension stores preferences, processed note IDs, AI classifications, and the label list in `chrome.storage.local` on your device.
- **Direct Communication with Xiaohongshu:** Operations such as reading note cards and uncollecting/unliking are performed directly between your browser and Xiaohongshu servers (`xiaohongshu.com` / `rednote.com`) using your existing browser session. No middleman server is used.
- **Optional AI Categorization (DeepSeek):** When you run AI classification, the extension sends your API key and a sample of note titles directly to DeepSeek (`api.deepseek.com`) to generate labels. Classification requests include note IDs, titles, authors, and existing label names so the model can reuse them and provide cleanup suggestions. The Extension author does not have access to your API key or the content sent.

## 2. Permissions Justification
- `storage`: Used to save settings, preferences, and processed note IDs locally on your computer.
- `sidePanel`: Used to display the management dashboard and search filters inside Chrome's native side panel.
- `https://*.xiaohongshu.com/*` & `https://*.rednote.com/*`: Required to read note elements on your profile page and execute uncollect/unlike actions that you confirm.
- `https://api.deepseek.com/*`: Required to request AI note categorization when you configure a DeepSeek API key.

## 3. Third-Party Sharing
The Extension does not share, transfer, or sell your data to any third parties for advertising or tracking purposes.

## 4. Changes to This Policy
We may update this Privacy Policy from time to time. Any changes will be posted in the Extension's public repository.

## 5. Contact
If you have any questions about this Privacy Policy, please open an issue in the project's repository.
