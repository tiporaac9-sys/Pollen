param([switch]$StopSharing)
$ErrorActionPreference = 'Stop'
try {
    $quizTailscale = Get-Command tailscale.exe -ErrorAction SilentlyContinue
    $quizTailscalePath = if ($quizTailscale) { $quizTailscale.Source } else { Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
    if (-not (Test-Path -LiteralPath $quizTailscalePath)) {
        Write-Host 'Install Tailscale on this PC: https://tailscale.com/download/windows'
        Write-Host 'Also install Tailscale on your phone and sign in to the same account on both devices.'
        exit 1
    }
    $env:QUIZ_TAILSCALE_CLI = $quizTailscalePath
    if ($StopSharing) {
        & node (Join-Path $PSScriptRoot 'phone.cjs') --stop
        exit $LASTEXITCODE
    }
    $quizStatusText = & $quizTailscalePath status --json
    if ($LASTEXITCODE -ne 0) { throw 'Tailscale is not ready.' }
    $quizStatus = $quizStatusText | ConvertFrom-Json
    if ($quizStatus.BackendState -ne 'Running') { throw 'Sign in and connect Tailscale on this PC first.' }
    $quizDns = ([string]$quizStatus.Self.DNSName).TrimEnd('.')
    if ($quizDns -notmatch '^[a-z0-9.-]+\.ts\.net$') { throw 'Enable MagicDNS in your Tailscale account first.' }
    $quizOwner = $quizStatus.User.PSObject.Properties | Where-Object Name -eq ([string]$quizStatus.Self.UserID) | Select-Object -First 1
    $quizLogin = [string]$quizOwner.Value.LoginName
    if (-not $quizLogin) { throw 'Use a personal Tailscale account for this PC, rather than a tagged device.' }
    $env:QUIZ_PHONE_ORIGIN = 'https://' + $quizDns + ':8443'
    $env:QUIZ_PHONE_USER = $quizLogin
    Write-Host 'Phone mode: private access for the Tailscale account that owns this PC.'
    Write-Host 'Keep Tailscale connected on your phone and PC. Keep the PC awake and this quiz window open.'
    Write-Host 'Select your API provider next. The phone URL is printed when sharing is ready.'
    & (Join-Path $PSScriptRoot 'Start Quiz.ps1')
    exit $LASTEXITCODE
} catch {
    Write-Host ('Could not start phone access: ' + $_.Exception.Message)
    Write-Host 'Check that Tailscale is connected, then run Start Phone Quiz.cmd again.'
    exit 1
} finally {
    $env:QUIZ_PHONE_ORIGIN = $null
    $env:QUIZ_PHONE_USER = $null
    $env:QUIZ_TAILSCALE_CLI = $null
}
