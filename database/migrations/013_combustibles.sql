-- v0.13 : carte des combustibles déduite de l'occupation du sol (ESA WorldCover 10 m 2021 par défaut).
-- La correspondance classe → modèle de combustible est une HYPOTHÈSE documentée, modifiable dans la plateforme.
INSERT INTO app_settings (key, value, description) VALUES ('combustibles', '{
  "occupation_sol": {
    "actif": true,
    "nom": "ESA WorldCover 10 m 2021 v200",
    "source": "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_{tuile}_Map.tif",
    "attribution": "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium (CC BY 4.0)",
    "correspondance": {
      "10": "A7", "20": "A6", "30": "A1", "40": "A3", "50": "NB", "60": "NB",
      "70": "NB", "80": "NB", "90": "A3", "95": "NB", "100": "NB"
    },
    "justification": {
      "10": "Couvert arboré hors massifs inventoriés : pinède à sous-bois inflammable (pin d''Alep dominant dans le Tell)",
      "20": "Arbustes : garrigue / broussailles sèches ; un maquis dense inventorié reste en A4",
      "30": "Herbacées sèches en saison des feux",
      "40": "Céréales sur pied (mai–juillet) ; après la moisson, les chaumes brûlent moins vite (A1)",
      "50": "Bâti : non combustible (les jardins et friches urbaines ne sont pas représentés)",
      "60": "Sol nu, végétation très clairsemée : considéré non combustible",
      "70": "Neige et glace", "80": "Eau permanente : coupure",
      "90": "Zones humides herbacées (roselières) : herbe haute",
      "95": "Mangroves (absentes d''Algérie)", "100": "Mousses et lichens"
    }
  },
  "defaut_hors_donnees": "A1"
}', 'Carte des combustibles : occupation du sol → modèles de combustible (hors massifs de l''inventaire)')
ON CONFLICT (key) DO NOTHING;
