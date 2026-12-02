# Pollen

**Turn dense pages into sweet results**

Turn PDF study material into quizzes, flashcards, notes, or step-by-step lessons. Choose how you want to study, add an optional focus note, and let your selected AI provider generate the material.

The Windows app includes a monochrome interface, ASCII-art icons, flexible quiz grading, missed-topic review, and new practice questions based on your mistakes.

## Install on Windows

1. Download the file ending in **-Setup.exe** from [GitHub Releases](https://github.com/tiporaac9-sys/pdf-to-quiz/releases), or use the latest installer in the local `release` folder.
2. Run the installer and follow the prompts. It creates desktop and Start menu shortcuts.
3. Open **Pollen**, then select **AI settings**.
4. Choose NVIDIA NIM, OpenAI, OpenCode, or OpenRouter. Enter your API key and model ID. Check **Remember on this PC** to save them with Windows encryption.
5. Drop a PDF into the app and choose **Quiz**, **Memorize**, **Notes**, or **Step-by-step lesson**.

Prefer no installation? Open the file ending in **-Portable.exe** directly. Both versions are for Windows x64; neither needs a separate Node.js installation. The builds are unsigned, so Windows may show an unknown-publisher notice.

AI generation requires internet and your own provider account. Provider usage limits or API credits apply; a ChatGPT subscription does not include API credits. Copy, download, or print study material you want to keep.

## Optional phone access

Install Node.js and Tailscale on your PC. Install Tailscale on your phone and sign in to the same account on both devices. Run **Start Phone Quiz.cmd**, then open the printed **PHONE URL** on your phone. Keep the PC awake and the server window open. Use **Stop Phone Access.cmd** to disable sharing.

Keep the phone launchers, PowerShell helpers, `server.cjs`, `phone.cjs`, `pdf-quiz.html`, `app.css`, `study-ui.js`, and `assets` folder together.
