@echo off
setlocal EnableExtensions
rem dsh-auto-restart helper. Launched detached through WMI by the Host plugin.
rem Usage: restart.cmd <delaySeconds> <dry|-> <exePath> <logPath> <taskName>
set "DELAY=%~1"
if "%DELAY%"=="" set "DELAY=2"
set "DRY=%~2"
set "EXE=%~3"
if "%EXE%"=="" set "EXE=D:\AI\DeepSeek Harness.exe"
set "LOG=%~4"
if "%LOG%"=="" set "LOG=%~dp0helper.log"
set "TASKNAME=%~5"
if "%TASKNAME%"=="" set "TASKNAME=DshRestart"
for %%F in ("%EXE%") do set "IMAGENAME=%%~nxF"

for %%D in ("%LOG%") do if not exist "%%~dpD" mkdir "%%~dpD" >nul 2>&1
>>"%LOG%" echo %DATE% %TIME% === helper armed delay=%DELAY%s dry=%DRY% exe="%EXE%" task=%TASKNAME% ===

if /I "%DRY%"=="dry" goto dry

set /a WAIT=%DELAY%+1
%SystemRoot%\System32\ping.exe -n %WAIT% 127.0.0.1 >nul

>>"%LOG%" echo %DATE% %TIME% === helper killing ===
taskkill /IM "%IMAGENAME%" /T /F >>"%LOG%" 2>&1

rem Wait until the old process is really gone; otherwise the new instance hits the single-instance lock.
set "GONE=0"
for /l %%i in (1,1,30) do (
  %SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
  tasklist /FI "IMAGENAME eq %IMAGENAME%" /NH 2>nul | find /I "%IMAGENAME%" >nul
  if errorlevel 1 (
    set "GONE=1"
    goto gone
  )
)
:gone
>>"%LOG%" echo %DATE% %TIME% === helper old process gone=%GONE% ===

set "BACK=0"
for /l %%r in (1,1,3) do (
  >>"%LOG%" echo %DATE% %TIME% === helper relaunching via schtasks try %%r ===
  schtasks /run /tn "%TASKNAME%" >>"%LOG%" 2>&1
  %SystemRoot%\System32\ping.exe -n 13 127.0.0.1 >nul
  tasklist /FI "IMAGENAME eq %IMAGENAME%" /NH 2>nul | find /I "%IMAGENAME%" >nul
  if not errorlevel 1 (
    %SystemRoot%\System32\ping.exe -n 6 127.0.0.1 >nul
    tasklist /FI "IMAGENAME eq %IMAGENAME%" /NH 2>nul | find /I "%IMAGENAME%" >nul
    if not errorlevel 1 (
      set "BACK=1"
      goto back
    )
  )
)

rem Scheduled task unavailable or failed: fall back to starting the exe directly.
>>"%LOG%" echo %DATE% %TIME% === helper schtasks failed; fallback direct start ===
start "" "%EXE%"
%SystemRoot%\System32\ping.exe -n 7 127.0.0.1 >nul
tasklist /FI "IMAGENAME eq %IMAGENAME%" /NH 2>nul | find /I "%IMAGENAME%" >nul
if not errorlevel 1 (
  set "BACK=1"
  goto back
)

rem Last resort: ask Explorer to open it as if double-clicked.
>>"%LOG%" echo %DATE% %TIME% === helper direct start failed; fallback explorer ===
explorer.exe "%EXE%"
%SystemRoot%\System32\ping.exe -n 7 127.0.0.1 >nul
tasklist /FI "IMAGENAME eq %IMAGENAME%" /NH 2>nul | find /I "%IMAGENAME%" >nul
if not errorlevel 1 set "BACK=1"

:back
>>"%LOG%" echo %DATE% %TIME% === helper app back=%BACK% ===
goto done

:dry
>>"%LOG%" echo %DATE% %TIME% === helper dry run: skipped kill and relaunch ===

:done
>>"%LOG%" echo %DATE% %TIME% === helper finished ===
endlocal
