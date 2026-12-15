@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
rem =====================================================================
rem  Construction des APK Android (gratuit, sur ce PC, sans compte Expo)
rem
rem  Utilisation (dans le dossier mobile) :
rem     construire-apk.bat                 -> application citoyenne
rem     construire-apk.bat lookout         -> un profil
rem     construire-apk.bat tous            -> les 5 applications
rem  Profils : citizen  forest-agent  lookout  drone-operator  management
rem
rem  Resultat : dossier mobile\apk\  (un fichier .apk par application)
rem =====================================================================

rem ---- Adresse du serveur de la plateforme vue par les telephones -----
rem  Laisser vide pour qu'elle soit demandee. Exemples :
rem    https://feux.mondomaine.dz        (diffusion : https obligatoire)
rem    http://192.168.1.20:4000          (essai sur le Wi-Fi local)
set "API_URL="

rem ---- Code pour changer l'adresse du serveur dans l'app CITOYENNE ----
rem  Vide = les citoyens ne peuvent pas changer l'adresse (recommande).
rem  Les applications professionnelles peuvent toujours la changer.
set "CONFIG_PIN="

cd /d "%~dp0"
set "PROFILS=%~1"
if "%PROFILS%"=="" set "PROFILS=citizen"
if /i "%PROFILS%"=="tous" set "PROFILS=citizen forest-agent lookout drone-operator management"

echo.
echo === Verification des outils ===
where node >nul 2>&1 || (echo [ERREUR] Node.js introuvable : installez-le depuis https://nodejs.org ^(version 20 ou plus^) & goto :erreur)

if not defined JAVA_HOME if exist "C:\Program Files\Android\Android Studio\jbr\bin\java.exe" set "JAVA_HOME=C:\Program Files\Android\Android Studio\jbr"
if not defined JAVA_HOME (echo [ERREUR] Java introuvable : definissez JAVA_HOME ^(dossier jbr d'Android Studio^) & goto :erreur)
if not exist "%JAVA_HOME%\bin\java.exe" (echo [ERREUR] JAVA_HOME ne contient pas bin\java.exe : %JAVA_HOME% & goto :erreur)

if not defined ANDROID_HOME if exist "%LOCALAPPDATA%\Android\Sdk" set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
if not defined ANDROID_HOME (echo [ERREUR] SDK Android introuvable : ouvrez Android Studio ^> SDK Manager, ou definissez ANDROID_HOME & goto :erreur)
set "ANDROID_SDK_ROOT=%ANDROID_HOME%"
set "PATH=%JAVA_HOME%\bin;%PATH%"
echo   Java        : %JAVA_HOME%
echo   SDK Android : %ANDROID_HOME%

if not exist "..\shared\package.json" (echo [ERREUR] Le dossier shared doit etre a cote du dossier mobile ^(structure du projet a conserver^) & goto :erreur)

if not exist "node_modules\expo-build-properties" (
  echo.
  echo === Installation des dependances ^(premiere fois, quelques minutes^) ===
  call npm install || goto :erreur
)

rem ---- Adresse du serveur ---------------------------------------------
if "%API_URL%"=="" (
  echo.
  echo Adresse du serveur de la plateforme pour les telephones
  echo   ex. https://feux.mondomaine.dz  ou  http://192.168.1.20:4000
  set /p "API_URL=Adresse : "
)
if "%API_URL%"=="" (echo [ERREUR] Adresse du serveur obligatoire & goto :erreur)
set "ALLOW_HTTP=0"
if /i "%API_URL:~0,7%"=="http://" (
  set "ALLOW_HTTP=1"
  echo [ATTENTION] Adresse en http : autorisee pour les essais, utilisez https pour la diffusion.
)

rem ---- Cle de signature ------------------------------------------------
if not exist "signature.properties" call :creer_cle || goto :erreur

if not exist "apk" mkdir apk
for %%P in (%PROFILS%) do (
  call :construire %%P || goto :erreur
)

echo.
echo ================================================================
echo  Termine. APK dans : %CD%\apk
echo  A installer sur le telephone ^(autoriser les sources inconnues^).
echo ================================================================
dir /b apk\*.apk
endlocal
pause
exit /b 0


rem =====================================================================
:construire
set "P=%~1"
echo.
echo ================================================================
echo  Application : %P%   ^|   serveur : %API_URL%
echo ================================================================
set "APP_PROFILE=%P%"
rem Memorise le profil pour les builds lances ensuite depuis Android Studio
set "HTTPJSON=false"
if "%ALLOW_HTTP%"=="1" set "HTTPJSON=true"
> compilation.json echo {"profile": "%P%", "apiUrl": "%API_URL%", "allowHttp": !HTTPJSON!, "configPin": "%CONFIG_PIN%"}

echo --- Generation du projet Android (dossier android) ---
call npx expo prebuild -p android --clean --no-install
if errorlevel 1 exit /b 1

echo --- Compilation (la premiere fois : 10 a 20 minutes) ---
pushd android
call gradlew.bat assembleRelease
if errorlevel 1 (popd & exit /b 1)
popd

set "SRC=android\app\build\outputs\apk\release\app-release.apk"
if not exist "%SRC%" (echo [ERREUR] APK introuvable : %SRC% & exit /b 1)
copy /y "%SRC%" "apk\FeuxAlgerie-%P%-0.8.0.apk" >nul
echo   OK : apk\FeuxAlgerie-%P%-0.8.0.apk
exit /b 0


rem =====================================================================
:creer_cle
echo.
echo === Cle de signature ===
echo Aucune cle trouvee (signature.properties). Elle va etre creee maintenant.
echo GARDEZ le fichier .jks et le mot de passe en lieu sur : sans eux, impossible
echo de publier une mise a jour des applications deja installees.
echo.
set "KS=%CD%\feux-algerie.jks"
if exist "%KS%" (
  echo Cle existante trouvee : %KS%
) else (
  set /p "ORG=Nom de l'organisme (ex. DGF) : "
  set /p "KSPASS=Mot de passe de la cle (6 caracteres minimum) : "
  "%JAVA_HOME%\bin\keytool" -genkeypair -v -keystore "%KS%" -alias feux -keyalg RSA -keysize 2048 -validity 10000 -storepass "!KSPASS!" -keypass "!KSPASS!" -dname "CN=Feux Algerie, O=!ORG!, C=DZ"
  if errorlevel 1 exit /b 1
)
if not defined KSPASS set /p "KSPASS=Mot de passe de la cle existante : "
set "KSF=%KS:\=/%"
> signature.properties echo storeFile=%KSF%
>> signature.properties echo storePassword=!KSPASS!
>> signature.properties echo keyAlias=feux
>> signature.properties echo keyPassword=!KSPASS!
echo   signature.properties cree (contient le mot de passe : ne pas le partager).
exit /b 0


:erreur
echo.
echo *** La construction a echoue. Copiez les messages ci-dessus pour diagnostic. ***
endlocal
pause
exit /b 1
