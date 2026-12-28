# Thunderpop Chess

- `public/`: the game, its privacy page, and the libraries and fonts it uses
- `netlify/server/index.mjs`: matches players and checks every online move
- `netlify.toml`: Netlify settings

Netlify finds all of this by itself once the repository is connected.
To run it on your own computer (Node 24): `npm install`, `npm start`, then open http://localhost:3000.
Other Node hosts can use the same two commands.

Games live in memory on one server instance. A new deploy ends games in progress. If you move to a
Netlify plan that runs several instances, keep `max` at 1 until games are stored in a database.
To sell the Family Pack, connect your store at `CONFIG.buyFamilyPack` in `public/index.html`.
