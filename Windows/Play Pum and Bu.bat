@echo off
rem Starts the game in a window of Microsoft Edge, which is part of Windows 10 and 11. Nothing is installed or downloaded.
rem
rem   --app                            a plain window without tabs and address bar
rem   --user-data-dir                  a profile of its own, so your usual browser stays as it is
rem   --allow-file-access-from-files   the page may read the game's files in this folder. Counts for this window only
rem   --force_high_performance_gpu     use the fast graphics card if a laptop has two

setlocal
cd /d "%~dp0"
if not exist "index.html" goto notUnpacked

set "browser=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%browser%" set "browser=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not exist "%browser%" set "browser=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%browser%" set "browser=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%browser%" goto noBrowser

set "here=%~dp0"
set "here=%here:\=/%"
start "" "%browser%" "--app=file:///%here%index.html" "--user-data-dir=%LocalAppData%\PumAndBu" --allow-file-access-from-files --force_high_performance_gpu --autoplay-policy=no-user-gesture-required --no-first-run --no-default-browser-check --hide-crash-restore-bubble --window-size=1512,982
exit /b 0

:notUnpacked
echo The game's other files are missing. If you opened this out of a zip file,
echo unpack the whole zip file first: right-click it and choose "Extract All".
pause
exit /b 1

:noBrowser
echo Neither Microsoft Edge nor Google Chrome was found. The game needs one of them to run.
pause
exit /b 1
