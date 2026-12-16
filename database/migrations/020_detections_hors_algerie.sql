-- v0.21 : détections satellitaires hors d'Algérie
-- Les services satellitaires sont interrogés sur un RECTANGLE (−8,7…12,0 E ; 18,9…37,2 N) qui déborde sur le Maroc,
-- la Tunisie, la Libye, le Niger, le Mali, la Mauritanie et la mer : ces détections sont classées « hors_algerie »
-- (sans alerte). La distance à la frontière permet de distinguer un vrai feu voisin d'une erreur de position.
ALTER TABLE satellite_detections ADD COLUMN border_distance_m NUMERIC;

UPDATE satellite_detections d SET border_distance_m = x.m
  FROM (SELECT d2.id, (SELECT min(ST_Distance(nb.geom::geography, d2.geom::geography)) FROM national_boundary nb) m
          FROM satellite_detections d2 WHERE d2.alert_decision = 'hors_algerie') x
 WHERE d.id = x.id;
