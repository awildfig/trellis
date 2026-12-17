# No external assets, on purpose

The control plane this console runs behind serves exactly one document route,
`GET /`. Every other static path is answered by the dispatcher tail:

```
$ curl -s -o /dev/null -w "%{http_code} %{content_type}\n" http://127.0.0.1:8792/assets/app.js
404
```

So any `.js`, `.css`, font, image or icon referenced from `index.html` would be
a failed subresource on the machine this ships to, and a failed subresource is a
console error. The shell is therefore self-contained:

- the theme and layout live in the one `<style>` block in `../index.html`;
- the fetch client, render states, config editor and router live in the core
  `<script type="module" id="core">`;
- each screen is its own `<script type="module" data-screen="…">` block that
  registers itself with `DESK.screen({ id, title, group, render })`.

`../login.html` is the one file that is separate, because it is a different
document (a page to sign in to, not a screen inside the console). It carries
its own inline CSS and script for the same reason.

If a future build of the control plane serves the directory statically, the
screen modules can be lifted out into real files without changing their bodies:
they only read `globalThis.DESK` and call `DESK.screen()`.
