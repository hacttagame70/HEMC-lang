@echo off
setlocal
title HEMC v1.0 Installer

set "HEMC_DIR=%USERPROFILE%\.hemc"

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js was not found. Install it from https://nodejs.org and run this again.
    pause
    exit /b 1
)

if not exist "%~dp0hemc.js" (
    echo [ERROR] hemc.js was not found next to install.bat.
    pause
    exit /b 1
)

if not exist "%HEMC_DIR%" mkdir "%HEMC_DIR%"
copy /Y "%~dp0hemc.js" "%HEMC_DIR%\hemc.js" >nul
if errorlevel 1 (
    echo [ERROR] Could not copy hemc.js to "%HEMC_DIR%".
    pause
    exit /b 1
)

> "%HEMC_DIR%\HEMC.cmd" echo @echo off
>> "%HEMC_DIR%\HEMC.cmd" echo node "%%USERPROFILE%%\.hemc\hemc.js" %%*

rem Edit the user PATH through the registry: no 1024-character limit (unlike setx),
rem and %%VARIABLES%% already stored in PATH are kept unexpanded.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $dir=Join-Path $env:USERPROFILE '.hemc'; $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true); $old=[string]$key.GetValue('Path','','DoNotExpandEnvironmentNames'); $parts=@($old -split ';' | Where-Object { $_ }); if ($parts -notcontains $dir) { $key.SetValue('Path', (($parts + $dir) -join ';'), 'ExpandString') }; $key.Close(); [Environment]::SetEnvironmentVariable('HEMC_TMP','1','User'); [Environment]::SetEnvironmentVariable('HEMC_TMP',$null,'User')"
if errorlevel 1 (
    echo [ERROR] Could not update PATH. Please add "%HEMC_DIR%" to your user PATH manually.
    pause
    exit /b 1
)

echo.
echo [OK] HEMC v1.0 was installed to "%HEMC_DIR%".
echo Close this window, open a NEW terminal, then try:
echo     HEMC --version
echo     HEMC i
echo     HEMC your_program.HMC
echo.
pause
