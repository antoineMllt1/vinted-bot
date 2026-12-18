@echo off
title Bot Vinted
cd /d "%~dp0"
:boucle
node .
echo.
echo Le bot s est arrete. Relance dans 10 secondes (ferme cette fenetre pour l arreter pour de bon).
timeout /t 10 /nobreak >nul
goto boucle
