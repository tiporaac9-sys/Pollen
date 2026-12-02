param([switch]$ForgetSavedKeys)

$ErrorActionPreference = 'Stop'
$quizProviders = @{
    nvidia = @('NVIDIA_API_KEY', 'NVIDIA NIM')
    openai = @('OPENAI_API_KEY', 'OpenAI')
    opencode = @('OPENCODE_API_KEY', 'OpenCode Console', 'OPENCODE_MODEL')
    openrouter = @('OPENROUTER_API_KEY', 'OpenRouter', 'OPENROUTER_MODEL')
}
$quizSettingsDir = Join-Path $env:LOCALAPPDATA 'TopicToTest'
if ($PSScriptRoot) { $env:QUIZ_APP_DIR = $PSScriptRoot }

# The phone launcher calls this helper directly; no separate desktop CMD is needed.
if (-not $ForgetSavedKeys -and (-not $env:QUIZ_PROVIDER -or -not $quizProviders.ContainsKey($env:QUIZ_PROVIDER))) {
    Write-Host 'Topic to Test - phone quiz server'
    Write-Host ''
    Write-Host '1. NVIDIA NIM'
    Write-Host '2. OpenAI'
    Write-Host '3. OpenCode'
    Write-Host '4. OpenRouter'
    Write-Host '5. Forget saved keys'
    while ($true) {
        $quizChoice = (Read-Host 'Choose [1-5]').Trim()
        if ($quizChoice -eq '5') { $ForgetSavedKeys = $true; break }
        $quizChoices = @{ '1' = 'nvidia'; '2' = 'openai'; '3' = 'opencode'; '4' = 'openrouter' }
        if ($quizChoices.ContainsKey($quizChoice)) { $env:QUIZ_PROVIDER = $quizChoices[$quizChoice]; break }
        Write-Host 'Enter a number from 1 to 5.'
    }
    Write-Host ''
}

if ($ForgetSavedKeys) {
    try {
        foreach ($quizProvider in $quizProviders.Keys) {
            $quizSavedPath = Join-Path $quizSettingsDir ($quizProvider + '.xml')
            if (Test-Path -LiteralPath $quizSavedPath) { Remove-Item -LiteralPath $quizSavedPath -Force }
        }
        Write-Host 'Forgot saved API keys and model settings. Your next launch will ask for a key again.'
        Write-Host 'Provider environment variables, if configured separately, are unchanged.'
        exit 0
    } catch {
        Write-Host 'Could not remove saved settings. Close the quiz app and try again.'
        exit 1
    }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js is required for phone access. Install the current LTS version from https://nodejs.org/'
    exit 1
}
$quizKeyEnv = $quizProviders[$env:QUIZ_PROVIDER][0]
$quizProviderName = $quizProviders[$env:QUIZ_PROVIDER][1]
$quizModelEnv = $quizProviders[$env:QUIZ_PROVIDER][2]
$quizSavedPath = Join-Path $quizSettingsDir ($env:QUIZ_PROVIDER + '.xml')

function ConvertFrom-QuizSecureValue([Security.SecureString]$Value) {
    $quizValuePtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($quizValuePtr).Trim()
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($quizValuePtr)
    }
}

# Hide both fields so a key accidentally pasted at either prompt stays private.
function Read-QuizPrivateValue([string]$Prompt) {
    $quizSecureValue = Read-Host $Prompt -AsSecureString
    try {
        return ConvertFrom-QuizSecureValue $quizSecureValue
    } finally {
        $quizSecureValue.Dispose()
    }
}

try {
    Write-Host ($quizProviderName + ' receives your notes when you generate a quiz.')
    if ($env:QUIZ_PROVIDER -eq 'openai') {
        Write-Host 'API credits required; ChatGPT subscriptions do not cover API usage.'
    } elseif ($env:QUIZ_PROVIDER -eq 'opencode') {
        Write-Host 'Console API credits required; the free chat tier does not apply.'
    } elseif ($env:QUIZ_PROVIDER -eq 'openrouter') {
        Write-Host 'Free models have usage limits. Paid models use credits.'
    }
    $quizLoadedSaved = $false
    $quizEnteredKey = $false
    $quizSavedModel = ''
    if (-not [Environment]::GetEnvironmentVariable($quizKeyEnv, 'Process') -and (Test-Path -LiteralPath $quizSavedPath)) {
        try {
            # Export-Clixml uses Windows DPAPI for SecureString values: same user and PC.
            $quizSaved = Import-Clixml -LiteralPath $quizSavedPath
            if ($quizSaved.ApiKey -isnot [Security.SecureString]) { throw 'Invalid saved settings.' }
            try {
                $quizSavedKey = ConvertFrom-QuizSecureValue $quizSaved.ApiKey
                if (-not $quizSavedKey) { throw 'Empty saved key.' }
                [Environment]::SetEnvironmentVariable($quizKeyEnv, $quizSavedKey, 'Process')
            } finally {
                $quizSaved.ApiKey.Dispose()
                $quizSavedKey = $null
            }
            if ($quizModelEnv -and $quizSaved.Model -is [string]) {
                $quizSavedModel = $quizSaved.Model
                if (-not [Environment]::GetEnvironmentVariable($quizModelEnv, 'Process')) { [Environment]::SetEnvironmentVariable($quizModelEnv, $quizSavedModel, 'Process') }
            }
            $quizLoadedSaved = $true
            Write-Host 'Using your remembered API key.'
        } catch {
            [Environment]::SetEnvironmentVariable($quizKeyEnv, $null, 'Process')
            Write-Host 'Could not unlock the saved key for this Windows account. Please enter it again.'
        }
    }
    if (-not [Environment]::GetEnvironmentVariable($quizKeyEnv, 'Process')) {
        [Environment]::SetEnvironmentVariable($quizKeyEnv, (Read-QuizPrivateValue 'API KEY: paste key (hidden)'), 'Process')
        $quizEnteredKey = $true
    }
    if (-not [Environment]::GetEnvironmentVariable($quizKeyEnv, 'Process')) {
        throw 'No API key was entered.'
    }
    if ($quizModelEnv) {
        $env:QUIZ_MODEL_ENV = $quizModelEnv
        $env:QUIZ_KEY_ENV = $quizKeyEnv
        $quizModelExample = if ($env:QUIZ_PROVIDER -eq 'openrouter') { 'openrouter/free' } else { 'minimax-m2.7' }
        # Use the server's validator so startup and generation enforce the same rules.
        $quizModelCheck = @'
const app = require(require('node:path').join(process.env.QUIZ_APP_DIR, 'server.cjs'));
try { app.validateModel(process.env[process.env.QUIZ_MODEL_ENV], process.env.QUIZ_PROVIDER, process.env[process.env.QUIZ_KEY_ENV]); }
catch (error) { console.log(error instanceof app.AppError ? error.message : 'Could not validate the model ID.'); process.exitCode = 1; }
'@
        while ($true) {
            $quizCurrentModel = [Environment]::GetEnvironmentVariable($quizModelEnv, 'Process')
            if (-not $quizCurrentModel) {
                Write-Host ('Model name, not your key. Example: ' + $quizModelExample)
                $quizChosenModel = Read-QuizPrivateValue 'MODEL ID: (hidden)'
                [Environment]::SetEnvironmentVariable($quizModelEnv, $quizChosenModel, 'Process')
            }
            & node -e $quizModelCheck
            if ($LASTEXITCODE -eq 0) { break }
            [Environment]::SetEnvironmentVariable($quizModelEnv, $null, 'Process')
            Write-Host 'Try the model ID again. Your key is already set.'
        }
    }
    $quizSaveSettings = $quizLoadedSaved -and $quizModelEnv -and $quizSavedModel -ne [Environment]::GetEnvironmentVariable($quizModelEnv, 'Process')
    if ($quizEnteredKey) {
        $quizRememberAnswer = Read-Host 'Remember this key on this PC (Windows-encrypted)? [Y/n]'
        $quizSaveSettings = $quizRememberAnswer.Trim() -match '^(y|yes)?$'
    }
    if ($quizSaveSettings) {
        $quizTempPath = $quizSavedPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
        $quizSecureKey = $null
        try {
            $null = New-Item -ItemType Directory -Path $quizSettingsDir -Force
            $quizSecureKey = ConvertTo-SecureString ([Environment]::GetEnvironmentVariable($quizKeyEnv, 'Process')) -AsPlainText -Force
            $quizModelToSave = if ($quizModelEnv) { [Environment]::GetEnvironmentVariable($quizModelEnv, 'Process').Trim() } else { '' }
            [pscustomobject]@{ ApiKey = $quizSecureKey; Model = $quizModelToSave } | Export-Clixml -LiteralPath $quizTempPath
            Move-Item -LiteralPath $quizTempPath -Destination $quizSavedPath -Force
            Write-Host 'Remembered securely.'
        } catch {
            Write-Host 'Could not save the key. You can still use it for this session.'
        } finally {
            if ($quizSecureKey) { $quizSecureKey.Dispose() }
            if (Test-Path -LiteralPath $quizTempPath) { Remove-Item -LiteralPath $quizTempPath -Force -ErrorAction SilentlyContinue }
        }
    }
    & node (Join-Path $env:QUIZ_APP_DIR 'server.cjs')
    exit $LASTEXITCODE
} catch {
    Write-Host 'Could not start. Check Node.js, the selected model, and your key input, then try again.'
    exit 1
} finally {
    [Environment]::SetEnvironmentVariable($quizKeyEnv, $null, 'Process')
    if ($quizModelEnv) { [Environment]::SetEnvironmentVariable($quizModelEnv, $null, 'Process') }
    $env:QUIZ_MODEL_ENV = $null
    $env:QUIZ_KEY_ENV = $null
}
