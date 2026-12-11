# integrations/

The mocked third-party services, each a separate HTTP service with its own
failure-mode switches: `payment/`, `sellers/` and `shipping/`. Every service
exposes `GET /admin/state` and `POST /admin/mode`. The bench as a whole is
described in `docs/test-bench-guide.md`. Fixed ports:
payment 4021, sellers 4022, shipping 4023.
