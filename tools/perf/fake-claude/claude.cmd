@ECHO off
REM The fake claude of the soak run (tools/perf/fake-claude/claude.js), shaped like an npm shim so
REM the app and the agent host follow it to the script.
SETLOCAL
SET dp0=%~dp0
node "%dp0%\claude.js" %*
