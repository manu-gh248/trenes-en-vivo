# Dibuja los iconos de la app (un tren sencillo sobre fondo azul).
# Uso: python3 scripts/make-icons.py
from PIL import Image, ImageDraw

BLUE = (11, 61, 145)
WHITE = (255, 255, 255)
YELLOW = (255, 196, 0)

def draw(size, rounded=True, pad=0.0):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    r = int(size * 0.22) if rounded else 0
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=r, fill=BLUE)
    s = size * (1 - 2 * pad)
    o = size * pad
    X = lambda v: o + v * s
    # Cuerpo del tren
    d.rounded_rectangle([X(.28), X(.18), X(.72), X(.70)], radius=int(s * .08), fill=WHITE)
    # Ventana
    d.rounded_rectangle([X(.34), X(.26), X(.66), X(.44)], radius=int(s * .03), fill=BLUE)
    # Faros
    for cx in (.37, .63):
        d.ellipse([X(cx - .04), X(.54), X(cx + .04), X(.62)], fill=YELLOW)
    # Vías
    d.line([X(.36), X(.72), X(.26), X(.86)], fill=WHITE, width=max(2, int(s * .03)))
    d.line([X(.64), X(.72), X(.74), X(.86)], fill=WHITE, width=max(2, int(s * .03)))
    d.line([X(.22), X(.82), X(.78), X(.82)], fill=WHITE, width=max(2, int(s * .025)))
    return img

draw(180, rounded=False).convert("RGB").save("public/icons/apple-touch-icon.png")
draw(192).save("public/icons/icon-192.png")
draw(512).save("public/icons/icon-512.png")
draw(512, rounded=False, pad=0.1).save("public/icons/icon-512-maskable.png")
print("Iconos creados en public/icons/")
