.PHONY: test vet catalog style scan

test:
	go test -race ./...

vet:
	go vet ./...

catalog:
	npm run catalog

style:
	npm run style:check

scan:
	node scripts/scan.mjs
