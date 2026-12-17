/**
 * Écran de démarrage de chaque application : couleur du profil et son pictogramme au centre
 * (au lieu de l'image provisoire du modèle Expo, étirée sur tout l'écran).
 *
 * Écrit res/drawable/fdz_splash.xml (fond de couleur + pictogramme centré, non déformé),
 * res/drawable-nodpi/fdz_splash_glyph.png, et fait pointer android:windowBackground dessus.
 * Utilisation (app.config.ts) : ['./plugins/withSplashProfil', { image, color }]
 */
const fs = require('fs');
const path = require('path');
const { withDangerousMod, withAndroidStyles, AndroidConfig } = require('expo/config-plugins');

module.exports = function withSplashProfil(config, { image, color }) {
  config = withDangerousMod(config, ['android', async (cfg) => {
    const res = path.join(cfg.modRequest.platformProjectRoot, 'app/src/main/res');
    fs.mkdirSync(path.join(res, 'drawable-nodpi'), { recursive: true });
    fs.mkdirSync(path.join(res, 'drawable'), { recursive: true });
    fs.copyFileSync(path.resolve(cfg.modRequest.projectRoot, image), path.join(res, 'drawable-nodpi/fdz_splash_glyph.png'));
    fs.writeFileSync(path.join(res, 'drawable/fdz_splash.xml'),
      `<?xml version="1.0" encoding="utf-8"?>
<layer-list xmlns:android="http://schemas.android.com/apk/res/android">
  <item><color android:color="${color}"/></item>
  <item android:width="220dp" android:height="220dp" android:gravity="center" android:drawable="@drawable/fdz_splash_glyph"/>
</layer-list>
`);
    return cfg;
  }]);
  return withAndroidStyles(config, (cfg) => {
    // thème de l'activité au lancement (Theme.App.SplashScreen) et thème de l'application
    for (const parent of [{ name: 'Theme.App.SplashScreen', parent: 'AppTheme' }, { name: 'AppTheme', parent: 'Theme.AppCompat.DayNight.NoActionBar' }]) {
      cfg.modResults = AndroidConfig.Styles.assignStylesValue(cfg.modResults, {
        add: true, parent, name: 'android:windowBackground', value: '@drawable/fdz_splash',
      });
    }
    return cfg;
  });
};
