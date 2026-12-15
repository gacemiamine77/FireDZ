-- Information de la population : réglages des bulletins et contenus de sécurité (modifiables en Administration).
-- Textes de conseils génériques à faire VALIDER par la Protection civile avant la mise en service.
INSERT INTO app_settings (key, value, description) VALUES
('risk_bulletins', '{
  "generation_automatique": true,
  "statistique": "p90",
  "niveau_notification_min": 3,
  "niveaux_fr": ["Très faible", "Faible", "Modéré", "Élevé", "Très élevé"],
  "niveaux_ar": ["ضعيف جدا", "ضعيف", "متوسط", "مرتفع", "مرتفع جدا"]
}', 'Bulletins de danger d''incendie par wilaya'),
('public_guidance', '{
  "statut": "Textes génériques à valider par la Protection civile",
  "niveaux": [
    {"fr": ["Restez attentif et signalez toute fumée suspecte (14 ou application)."],
     "ar": ["ابقوا يقظين وأبلغوا عن أي دخان مشبوه (14 أو التطبيق)."]},
    {"fr": ["Pas de feu en forêt ni à moins de 200 m.", "Signalez toute fumée suspecte (14 ou application)."],
     "ar": ["لا تشعلوا النار في الغابة ولا على مسافة أقل من 200 م منها.", "أبلغوا عن أي دخان مشبوه (14 أو التطبيق)."]},
    {"fr": ["Aucun feu ni barbecue en forêt ou à proximité.", "Ne jetez pas de mégots ; ne brûlez pas de déchets ou de chaumes.", "Débroussaillez autour des habitations."],
     "ar": ["لا نار ولا شواء في الغابة أو بالقرب منها.", "لا ترموا أعقاب السجائر ولا تحرقوا النفايات أو بقايا المحاصيل.", "نظفوا الأعشاب حول المنازل."]},
    {"fr": ["Évitez de vous rendre en forêt.", "Tout feu (barbecue, brûlage, travaux produisant des étincelles) est à proscrire.", "Garez votre véhicule hors des herbes sèches.", "Au moindre départ de feu : appelez immédiatement le 14."],
     "ar": ["تجنبوا الذهاب إلى الغابة.", "يُمنع كل إشعال للنار (شواء، حرق، أشغال تُحدث شرارات).", "لا تركنوا سياراتكم فوق الأعشاب الجافة.", "عند أي بداية حريق: اتصلوا فورا بالرقم 14."]},
    {"fr": ["Ne vous rendez pas en forêt.", "Aucun feu, aucune activité produisant des étincelles.", "Préparez-vous : gardez votre téléphone chargé et suivez les consignes des autorités.", "Au moindre départ de feu : appelez immédiatement le 14."],
     "ar": ["لا تذهبوا إلى الغابة.", "لا نار ولا أي نشاط يُحدث شرارات.", "استعدوا: احتفظوا بهاتف مشحون واتبعوا تعليمات السلطات.", "عند أي بداية حريق: اتصلوا فورا بالرقم 14."]}
  ],
  "instructions": {
    "se_preparer": {"fr": ["Préparez un sac : papiers, médicaments, eau, lampe, chargeur.", "Garez le véhicule dans le sens du départ, réservoir plein si possible.", "Restez à l''écoute des consignes ; ne partez pas avant l''ordre sauf danger immédiat."],
                    "ar": ["حضروا حقيبة: الوثائق، الأدوية، الماء، مصباح، شاحن.", "اركنوا السيارة في اتجاه المغادرة، والخزان ممتلئ إن أمكن.", "تابعوا التعليمات؛ لا تغادروا قبل الأمر إلا في حالة خطر فوري."]},
    "evacuer": {"fr": ["Partez immédiatement par l''itinéraire indiqué vers le point de rassemblement.", "N''empruntez jamais une route traversant la fumée ou les flammes.", "Fermez portes et fenêtres, ne revenez pas chercher d''affaires.", "Signalez-vous au point de rassemblement ; suivez les forces de l''ordre."],
                "ar": ["غادروا فورا عبر المسار المحدد نحو نقطة التجمع.", "لا تسلكوا أبدا طريقا يمر عبر الدخان أو اللهب.", "أغلقوا الأبواب والنوافذ، ولا تعودوا لأخذ أغراض.", "سجلوا حضوركم في نقطة التجمع واتبعوا قوات الأمن."]},
    "se_confiner": {"fr": ["Restez à l''intérieur d''un bâtiment en dur ; ne sortez pas sur la route.", "Fermez portes, fenêtres et volets ; bouchez les aérations avec des linges mouillés.", "Remplissez des récipients d''eau ; éloignez-vous des fenêtres.", "Sortez seulement après le passage du feu ou sur ordre des secours."],
                    "ar": ["ابقوا داخل مبنى صلب؛ لا تخرجوا إلى الطريق.", "أغلقوا الأبواب والنوافذ والمصاريع؛ سدوا فتحات التهوية بقطع قماش مبللة.", "املأوا أواني بالماء وابتعدوا عن النوافذ.", "لا تخرجوا إلا بعد مرور النار أو بأمر من رجال الإنقاذ."]},
    "fin_alerte": {"fr": ["Le danger est écarté dans ce secteur.", "Revenez seulement par les routes ouvertes ; méfiez-vous des reprises de feu.", "Signalez toute fumée (14 ou application)."],
                   "ar": ["زال الخطر في هذا القطاع.", "عودوا فقط عبر الطرق المفتوحة؛ احذروا من تجدد الاشتعال.", "أبلغوا عن أي دخان (14 أو التطبيق)."]}
  },
  "toujours": {"fr": ["Danger immédiat : Protection civile 14.", "Ne restez pas dans un véhicule dans la fumée : si vous êtes bloqué, arrêtez-vous à l''écart de la végétation, phares allumés, vitres fermées, et appelez le 14."],
               "ar": ["خطر فوري: الحماية المدنية 14.", "لا تبقوا في سيارة وسط الدخان: إذا حوصرتم، توقفوا بعيدا عن النباتات، الأضواء مشتعلة والنوافذ مغلقة، واتصلوا بالرقم 14."]}
}', 'Conseils de sécurité affichés dans l''application citoyenne (à valider par la Protection civile)')
ON CONFLICT (key) DO NOTHING;
