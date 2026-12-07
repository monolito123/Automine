# Automine brand files

The visual identity of Automine: logo, icons, illustrations and design tokens. The full brand book (in Portuguese) is the design system at https://claude.ai/artifact/CGW1TU1mxRbFUUgqtKHeMB. It covers logo rules, the two colour themes, typography, voice and tone, and components. The link is private until it is shared from the page's Share menu.

These files are copies of what the design system holds. If you change one, change both.

## Logos (`logos/`)

"noite" versions are for dark backgrounds and "dia" versions are for light ones. The wordmark is outlined (Unbounded SemiBold), and the dot on the "i" is the gold gem from the symbol, so never retype it with the font.

| File | Use |
|---|---|
| `automine-horizontal-noite.svg` | Main logo, on dark backgrounds |
| `automine-horizontal-dia.svg` | On light backgrounds: proposals, documents, e-mail |
| `automine-empilhada-noite.svg`, `automine-empilhada-dia.svg` | Stacked, for square or tall spaces |
| `automine-simbolo-noite.svg`, `automine-simbolo-dia.svg` | Symbol only |
| `automine-logotipo-noite.svg`, `automine-logotipo-dia.svg` | Wordmark only |
| `automine-horizontal-branco.svg`, `automine-simbolo-branco.svg` | One colour, white `#ffffff` |
| `automine-horizontal-tinta.svg`, `automine-simbolo-tinta.svg` | One colour, ink `#160f33` |
| `automine-favicon.svg` | Below 24px: the gem fills the window, on a rounded night tile |
| `automine-avatar.svg`, `automine-avatar-1024.png` | Profile picture for WhatsApp Business, Instagram and LinkedIn (safe for round crops) |
| `automine-horizontal-noite.png`, `automine-horizontal-dia.png` | 1600 × 314 px, transparent, for Word and PowerPoint |
| `automine-simbolo-dia-256.png` | Symbol for e-mail signatures (Gmail does not show SVG) |

- **Clear space:** half the symbol's height on every side.
- **Minimum size:** horizontal 96 px wide, stacked 64 px, symbol 24 px. Below that, use the favicon.

## Icons (`iconografia/`)

These are the site's 19 line icons on a 24 px grid, with a 1.8 stroke and round caps and joins. The files use violet-500 (`#5b49e6`); change `stroke` (and `fill` on `whatsapp`, `play` and `spark`) to recolour them. Each name matches the `#i-<name>` symbol in the sprite in `index.html`.

## Illustrations (`elementos/`)

- `portal-da-mina.svg`: the hero illustration.
- `gema.svg`: the faceted gem.
- `lingotes-bronze.svg`, `lingotes-prata.svg` and `lingotes-ouro.svg`: one, two and three ingots for the Bronze, Prata and Ouro plans.
- `estratos.svg`: the wavy band between sections.

## Tokens (`tokens.json`)

These are the design tokens:

- 64 colours in two themes: `dark` ("Noite", the site) and `light` ("Dia", documents and e-mail);
- type styles for Unbounded and Manrope (the font files are in `assets/fonts/`);
- spacing, radii, shadows and gradients.

Tokens that share a name with a custom property at the top of `assets/css/styles.css` have the same value on the dark theme. The one exception is `gutter`: the site's value is fluid, and the token holds its 40 px maximum.

## Not yet on the site

The site still uses the earlier version of the symbol, with the name typed in the font. Applying the new logo means updating the header and footer in `index.html`, the 404 page, `assets/img/favicon.svg` and the icon PNGs.
