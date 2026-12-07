OPENAPI_GEN_VERSION := 6.4.0

build: setup-all gen-openapi
	npm run build:production

.PHONY: gen-openapi
gen-openapi: gen-metrics-spec
	mvn clean package -f ./openapi-generator -DskipTests

	# setup the custom generator and generate files
	java -cp \
	openapi-generator/target/fullstory-typescript-openapi-generator-1.0.0.jar:node_modules/@openapitools/openapi-generator-cli/versions/$(OPENAPI_GEN_VERSION).jar \
	org.openapitools.codegen.OpenAPIGenerator \
	batch --clean openapi-generator-configs/*.json

	# fix any lint errors for the generated comments and descriptions
	npm run lint:fix

# metrics.swagger.json is copied by hand from mn (like events and users); metrics.proto supplies the
# oneof member lists. The converter rewrites x-fs-oneof messages into OpenAPI 3 oneOf.
.PHONY: gen-metrics-spec
gen-metrics-spec:
	node scripts/swagger-oneof-to-openapi3.mjs specs/metrics.swagger.json specs/metrics.proto specs/metrics.openapi.json

.PHONY: setup-all
setup-all: 
	npm ci
	make setup-openapi

setup-openapi:
	npx @openapitools/openapi-generator-cli version-manager set $(OPENAPI_GEN_VERSION)
