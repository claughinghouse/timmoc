<div align="center">

# [timmoc.dev](https://timmoc.dev)

</div>

## 📖 What is this?

A [What The Commit](https://whatthecommit.com/) clone built as a Cloudflare Worker. It returns random commit messages for those times when you just need to ship code and don't want to think about commit messages. I started this project when [commitment](https://github.com/ngerakines/commitment) and [whatthecommit](https://whatthecommit.com) were down.

---

## 🚀 How to use

| Endpoint  | Description                                                                   | Try it                                         | Response            |
| --------- | ----------------------------------------------------------------------------- | ---------------------------------------------- | ------------------- |
| `/`       | Returns a random commit message in plain text                                 | [timmoc.dev](https://timmoc.dev)               | `Wubbalubbadubdub!` |
| `/unique` | Returns a message your IP hasn't seen yet, then generates new ones with AI    | [timmoc.dev/unique](https://timmoc.dev/unique) | Plain text          |

#### For a list of quotes, see [quotes.ts](https://github.com/claughinghouse/timmoc/blob/main/src/quotes.ts)

I have an alias in my [.gitconfig](https://github.com/claughinghouse/dotfiles/blob/main/dot_gitconfig#L12) that allows me to run `git yolo` and it will commit with a random commit message from this repo. If I feel really adventurous, I can run `git yeet` and it will add all the files, commit them, and push.

You can add this git alias and be up and running quickly.

```bash
git config --global alias.timmoc '!f() { message=$(curl -fsS https://timmoc.dev) && git commit -m "$message"; }; f'
```

Then just run `git timmoc` to add a random commit message to your staged changes. Keep the double quotes around `"$message"` (`curl -fsS` with `&&` prevents HTTP errors from turning into commit messages, and quoting avoids shell expansion on joke quotes like `$(rm -rvf .)`).

### Unique commits (`/unique`)

If you'd rather not see repeats, use `/unique` instead:

```bash
git config --global alias.timmoc-unique '!f() { message=$(curl -fsS https://timmoc.dev/unique) && git commit -m "$message"; }; f'
```

How it works:

- Each IP gets a SQLite-backed Durable Object keyed by an HMAC-SHA256 hash of `CF-Connecting-IP` (using `IP_HASH_SECRET`, with IPv6 masked to `/64`). History expires 365 days after the first `/unique` request and is cleaned up by a Durable Object alarm.
- Until your IP has seen everything in `src/quotes.ts`, `/unique` picks an unseen quote from the list with no rate limit.
- Once the list is exhausted, it calls Workers AI (`@cf/ibm-granite/granite-4.0-h-micro`) with a bounded sample of quotes and recent generations to produce a new single-line message. AI generation is limited to 5 attempts per rolling 60 seconds per IP plus a global cap of 30/min and 1,000/day (`429` with `Retry-After`), retrying up to 3 times within a 15-second budget (`503` if generation fails).
- Shared IPs (or IPv6 `/64` peers) share history, switching IPs starts a fresh one, and `/` stays completely stateless.

## But why?

Since most of my projects are solo ventures, I dislike spending time and creative juices creating commit messages that I may never see again. I would rather `git yeet` my changes and iterate rapidly.

## Development & deployment

Built with [Alchemy](https://alchemy.run/) and [Effect](https://effect.website/) on Cloudflare Workers. Set `IP_HASH_SECRET` in `.env` locally (and as a GitHub Actions secret for production deploys).

- `aube run dev`: run locally
- `aube run check`: format, lint, and type-check
- `aube run test`: run tests in local `workerd` (AI inference is stubbed)
- `aube run plan` / `aube run deploy`: preview or deploy production

Production deploys manage the `timmoc.dev` custom WAF rule in [`infra/waf.ts`](./infra/waf.ts) via [`alchemy.run.ts`](./alchemy.run.ts). Anything other than `GET`/`HEAD` to `/`, `/unique`, `/robots.txt`, or `/cdn-cgi/*` gets a Managed Challenge. Add any new routes to `infra/waf.ts` before deploying, and keep custom WAF rules in code since deploys own the full custom-firewall phase. This WAF rule only applies to `timmoc.dev`, not `workers.dev` or preview URLs.

Notes from building the initial `/unique` feature with an AI coding assistant are in [AI_DEVELOPMENT.md](./AI_DEVELOPMENT.md).

## 🫶 Contributing

Want to see your commit message added to the list? Submit a PR with your commit message added to the [quotes.ts](https://github.dev/claughinghouse/timmoc/blob/main/src/quotes.ts) file. If you want to add a new feature, please open an issue first.

## 🤝 Gratitude and Thanks

Thanks to [Nick Gerakines](https://github.com/ngerakines) for creating [commitment](https://github.com/ngerakines/commitment) and the original [whatthecommit](https://whatthecommit.com) that inspired this project.
