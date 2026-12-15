/**
 * Plugin de configuration Expo : signe les APK/AAB « release » avec VOTRE clé, à partir du fichier
 * mobile/signature.properties (jamais versionné). Survit à « expo prebuild --clean ».
 *
 * signature.properties :
 *   storeFile=C:/chemin/feux-algerie.jks      (chemin absolu, barres obliques « / »)
 *   storePassword=...
 *   keyAlias=feux
 *   keyPassword=...
 *
 * Sans ce fichier, le build release est signé avec la clé de test (debug) : installable, mais à ne pas diffuser.
 */
const { withAppBuildGradle } = require('expo/config-plugins');

const MARK = '// fdz-signature-release';
const BLOCK = `
${MARK}
def fdzSignature = new Properties()
def fdzSignatureFile = new File(rootDir.parentFile, "signature.properties")
if (fdzSignatureFile.exists()) { fdzSignatureFile.withInputStream { fdzSignature.load(it) } }
android {
    signingConfigs {
        fdzRelease {
            if (fdzSignatureFile.exists()) {
                storeFile file(fdzSignature['storeFile'])
                storePassword fdzSignature['storePassword']
                keyAlias fdzSignature['keyAlias']
                keyPassword fdzSignature['keyPassword']
            }
        }
    }
    buildTypes {
        release {
            if (fdzSignatureFile.exists()) {
                signingConfig signingConfigs.fdzRelease
            } else {
                println("ATTENTION : mobile/signature.properties absent : APK signé avec la clé de TEST (ne pas diffuser)")
            }
        }
    }
}
`;

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (c) => {
    if (!c.modResults.contents.includes(MARK)) c.modResults.contents += BLOCK;
    return c;
  });
};
