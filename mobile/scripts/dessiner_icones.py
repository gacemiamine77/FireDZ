"""Icônes des cinq applications Android (une par profil, couleur de mobile_profiles.json).

    python3 mobile/scripts/dessiner_icones.py

Écrit pour chaque profil, dans mobile/assets/profils/<profil>/ :
  icon.png                    1024 × 1024, fond de couleur (icône classique)
  adaptive-foreground.png     1024 × 1024, pictogramme blanc dans la zone sûre (icône adaptative Android)
  adaptive-monochrome.png     1024 × 1024, pictogramme seul (icônes à thème d'Android 13 et plus)
  notification.png            96 × 96, pictogramme blanc sur fond transparent (barre de notifications)
  apercu.png                  planche des cinq icônes (contrôle visuel)

Les pictogrammes sont dessinés ici (aucune image externe) : citoyen = flamme, agent forestier = agent au
chapeau et pin, vigie = poste de guet sur sa colline, drone = quadricoptère vu de dessus, responsables = bouclier
et flamme. Dépendance : cairocffi (pip install cairocffi).
"""
import json
import math
import pathlib

import cairocffi as cairo

ROOT = pathlib.Path(__file__).resolve().parents[2]
PROFILES = json.loads((ROOT / 'shared/data/mobile_profiles.json').read_text(encoding='utf-8'))
OUT = ROOT / 'mobile/assets/profils'


def rgb(h: str):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


def rrect(c, x, y, w, h, r):
    c.new_sub_path()
    c.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    c.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    c.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    c.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    c.close_path()


# ------------------------------------------------------------------ pictogrammes (repère [-1, 1], y vers le bas)

def flame_path(c, s=1.0, dx=0.0, dy=0.0):
    """Flamme : pointe en haut, base arrondie."""
    def P(x, y):
        return dx + x * s, dy + y * s
    c.move_to(*P(0.02, -0.92))
    c.curve_to(*P(0.18, -0.62), *P(0.62, -0.38), *P(0.62, 0.18))
    c.curve_to(*P(0.62, 0.62), *P(0.32, 0.88), *P(0.0, 0.88))
    c.curve_to(*P(-0.34, 0.88), *P(-0.62, 0.62), *P(-0.62, 0.22))
    c.curve_to(*P(-0.62, -0.12), *P(-0.42, -0.28), *P(-0.3, -0.48))
    c.curve_to(*P(-0.26, -0.28), *P(-0.18, -0.16), *P(-0.08, -0.12))
    c.curve_to(*P(-0.14, -0.46), *P(-0.06, -0.72), *P(0.02, -0.92))
    c.close_path()


def inner_flame(c, s=1.0, dx=0.0, dy=0.0):
    def P(x, y):
        return dx + x * s, dy + y * s
    c.move_to(*P(0.04, -0.08))
    c.curve_to(*P(0.14, 0.12), *P(0.34, 0.26), *P(0.34, 0.5))
    c.curve_to(*P(0.34, 0.7), *P(0.18, 0.8), *P(0.0, 0.8))
    c.curve_to(*P(-0.2, 0.8), *P(-0.34, 0.68), *P(-0.34, 0.5))
    c.curve_to(*P(-0.34, 0.3), *P(-0.12, 0.16), *P(0.04, -0.08))
    c.close_path()


def draw_citizen(c):
    c.set_fill_rule(cairo.FILL_RULE_EVEN_ODD)
    flame_path(c, 0.95, 0, 0.02)
    inner_flame(c, 0.95, 0, 0.02)
    c.fill()


def draw_forest_agent(c):
    # pin à droite
    c.move_to(0.62, -0.78)
    for (w, y0, y1) in ((0.2, -0.78, -0.42), (0.28, -0.56, -0.14), (0.36, -0.32, 0.16)):
        pass
    for (w, top, base) in ((0.2, -0.82, -0.42), (0.28, -0.6, -0.12), (0.36, -0.36, 0.18)):
        c.move_to(0.6, top)
        c.line_to(0.6 + w, base)
        c.line_to(0.6 - w, base)
        c.close_path()
    c.rectangle(0.55, 0.16, 0.1, 0.2)
    c.fill()
    # agent : buste, tête, chapeau à large bord
    ax = -0.18
    rrect(c, ax - 0.56, 0.36, 1.12, 0.6, 0.26)            # épaules
    c.fill()
    c.arc(ax, 0.02, 0.27, 0, 2 * math.pi)                 # tête
    c.fill()
    c.save()                                              # bord du chapeau
    c.translate(ax, -0.2)
    c.scale(0.6, 0.12)
    c.arc(0, 0, 1, 0, 2 * math.pi)
    c.restore()
    c.fill()
    c.move_to(ax - 0.27, -0.2)                            # calotte (pincée au sommet)
    c.curve_to(ax - 0.27, -0.5, ax - 0.12, -0.56, ax - 0.04, -0.46)
    c.line_to(ax, -0.52)
    c.line_to(ax + 0.04, -0.46)
    c.curve_to(ax + 0.12, -0.56, ax + 0.27, -0.5, ax + 0.27, -0.2)
    c.close_path()
    c.fill()
    # col en V et écusson évidés
    c.set_operator(cairo.OPERATOR_CLEAR)
    c.move_to(ax - 0.16, 0.36)
    c.line_to(ax, 0.56)
    c.line_to(ax + 0.16, 0.36)
    c.close_path()
    c.fill()
    star(c, ax + 0.3, 0.66, 0.1)
    c.fill()
    c.arc(ax, 0.3, 0.06, 0, 2 * math.pi)                  # cou dégagé du col
    c.set_operator(cairo.OPERATOR_OVER)


def star(c, x, y, r):
    for i in range(10):
        a = -math.pi / 2 + i * math.pi / 5
        rr = r if i % 2 == 0 else r * 0.45
        (c.move_to if i == 0 else c.line_to)(x + rr * math.cos(a), y + rr * math.sin(a))
    c.close_path()


def draw_lookout(c):
    # colline
    c.move_to(-0.95, 0.92)
    c.curve_to(-0.6, 0.6, 0.6, 0.6, 0.95, 0.92)
    c.close_path()
    c.fill()
    # pieds et croisillons
    c.set_line_width(0.075)
    c.set_line_cap(cairo.LINE_CAP_ROUND)
    for x0, x1 in ((-0.42, -0.26), (0.42, 0.26)):
        c.move_to(x0, 0.72)
        c.line_to(x1, -0.02)
    c.move_to(-0.38, 0.52); c.line_to(0.3, 0.2)
    c.move_to(0.38, 0.52); c.line_to(-0.3, 0.2)
    c.move_to(-0.33, 0.2); c.line_to(0.33, 0.2)
    c.stroke()
    # cabine et toit
    rrect(c, -0.4, -0.36, 0.8, 0.36, 0.04)
    c.fill()
    c.move_to(-0.52, -0.34)
    c.line_to(0.0, -0.74)
    c.line_to(0.52, -0.34)
    c.close_path()
    c.fill()
    # baie vitrée évidée
    c.set_operator(cairo.OPERATOR_CLEAR)
    c.rectangle(-0.3, -0.27, 0.6, 0.14)
    c.fill()
    c.set_operator(cairo.OPERATOR_OVER)
    # regards du guetteur
    c.set_line_width(0.06)
    for sgn in (-1, 1):
        for k, r in enumerate((0.62, 0.8)):
            c.new_sub_path()
            if sgn < 0:
                c.arc_negative(0, -0.2, r, math.pi + 0.35, math.pi - 0.35)
            else:
                c.arc(0, -0.2, r, -0.35, 0.35)
            c.stroke()


def draw_drone(c):
    c.set_line_cap(cairo.LINE_CAP_ROUND)
    arms = [(-0.56, -0.56), (0.56, -0.56), (-0.56, 0.56), (0.56, 0.56)]
    c.set_line_width(0.13)
    for x, y in arms:
        c.move_to(0, 0)
        c.line_to(x, y)
    c.stroke()
    c.set_line_width(0.075)
    for x, y in arms:
        c.new_sub_path()
        c.arc(x, y, 0.3, 0, 2 * math.pi)
        c.stroke()
        c.arc(x, y, 0.07, 0, 2 * math.pi)
        c.fill()
        # pales
        c.set_line_width(0.05)
        for a in (0.4, 0.4 + math.pi):
            c.move_to(x, y)
            c.line_to(x + 0.22 * math.cos(a), y + 0.22 * math.sin(a))
        c.stroke()
        c.set_line_width(0.075)
    rrect(c, -0.24, -0.24, 0.48, 0.48, 0.12)
    c.fill()
    # caméra (évidée)
    c.set_operator(cairo.OPERATOR_CLEAR)
    c.arc(0, 0.06, 0.09, 0, 2 * math.pi)
    c.fill()
    c.set_operator(cairo.OPERATOR_OVER)
    c.arc(0, 0.06, 0.045, 0, 2 * math.pi)
    c.fill()


def draw_management(c):
    c.move_to(0, -0.9)
    c.curve_to(0.3, -0.72, 0.56, -0.66, 0.74, -0.66)
    c.curve_to(0.74, 0.0, 0.62, 0.56, 0.0, 0.92)
    c.curve_to(-0.62, 0.56, -0.74, 0.0, -0.74, -0.66)
    c.curve_to(-0.56, -0.66, -0.3, -0.72, 0, -0.9)
    c.close_path()
    c.fill()
    c.set_operator(cairo.OPERATOR_CLEAR)
    flame_path(c, 0.5, 0, 0.02)
    c.fill()
    c.set_operator(cairo.OPERATOR_OVER)
    inner_flame(c, 0.5, 0, 0.02)
    c.fill()


GLYPHS = {
    'citizen': draw_citizen,
    'forest-agent': draw_forest_agent,
    'lookout': draw_lookout,
    'drone-operator': draw_drone,
    'management': draw_management,
}


# ------------------------------------------------------------------ rendu

def glyph_surface(profile: str, size: int, scale: float):
    """Pictogramme blanc sur fond transparent ; scale = demi-largeur du repère [-1, 1] en pixels."""
    s = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    c = cairo.Context(s)
    c.set_antialias(cairo.ANTIALIAS_BEST)
    c.translate(size / 2, size / 2)
    c.scale(scale, scale)
    c.set_source_rgb(1, 1, 1)
    GLYPHS[profile](c)
    return s


def render(profile: str, color: str):
    d = OUT / profile
    d.mkdir(parents=True, exist_ok=True)
    # icône adaptative : zone sûre = disque de 66 % du côté ; le pictogramme tient dans ~56 %
    fg = glyph_surface(profile, 1024, 1024 * 0.28)
    fg.write_to_png(str(d / 'adaptive-foreground.png'))
    fg.write_to_png(str(d / 'adaptive-monochrome.png'))
    # icône classique : fond de couleur avec léger dégradé, pictogramme à ~62 %
    s = cairo.ImageSurface(cairo.FORMAT_ARGB32, 1024, 1024)
    c = cairo.Context(s)
    r, g, b = rgb(color)
    grad = cairo.LinearGradient(0, 0, 0, 1024)
    grad.add_color_stop_rgb(0, min(1, r * 1.18 + 0.04), min(1, g * 1.18 + 0.04), min(1, b * 1.18 + 0.04))
    grad.add_color_stop_rgb(1, r * 0.82, g * 0.82, b * 0.82)
    c.set_source(grad)
    c.paint()
    c.set_source_surface(glyph_surface(profile, 1024, 1024 * 0.31), 0, 0)
    c.paint()
    s.write_to_png(str(d / 'icon.png'))
    glyph_surface(profile, 96, 96 * 0.44).write_to_png(str(d / 'notification.png'))
    return s


def main():
    tiles = []
    for profile, p in PROFILES.items():
        tiles.append(render(profile, p['color']))
    # planche de contrôle : icônes masquées en cercle (comme sur la plupart des lanceurs)
    t = 220
    sheet = cairo.ImageSurface(cairo.FORMAT_ARGB32, t * len(tiles) + 40, t + 40)
    c = cairo.Context(sheet)
    c.set_source_rgb(0.95, 0.95, 0.95)
    c.paint()
    for i, s in enumerate(tiles):
        c.save()
        c.translate(20 + i * t + 10, 30)
        c.arc(100, 100, 100, 0, 2 * math.pi)
        c.clip()
        c.scale(200 / 1024, 200 / 1024)
        c.set_source_surface(s, 0, 0)
        c.paint()
        c.restore()
    sheet.write_to_png(str(OUT / 'apercu.png'))
    print('Icônes écrites dans', OUT)


if __name__ == '__main__':
    main()
