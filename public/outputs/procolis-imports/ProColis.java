// Java 17. Exécuter côté serveur avec java ProColis.java liste
import java.net.URI;
import java.net.http.*;
import java.nio.file.*;
import java.time.Duration;
import java.util.UUID;

public class ProColis {
    public static void main(String[] args) throws Exception {
        String action = args.length == 0 ? "liste" : args[0];
        if (action.equals("uuid")) {
            System.out.println(UUID.randomUUID());
            return;
        }
        String key = System.getenv("PROCOLIS_API_KEY");
        String url = System.getenv("PROCOLIS_API_URL");
        if (url == null || key == null || key.isBlank()) throw new IllegalArgumentException("Variables manquantes");
        URI base = URI.create(url);
        if (!"https".equalsIgnoreCase(base.getScheme()) || base.getUserInfo() != null ||
                base.getQuery() != null || base.getFragment() != null) throw new IllegalArgumentException("URL HTTPS requise");
        String path = switch (action) {
            case "zones" -> "/zones";
            case "liste" -> "/parcels?page=1";
            case "creer" -> "/parcels";
            case "suivi" -> "/parcels/" + UUID.fromString(args.length > 1 ? args[1] : "");
            default -> throw new IllegalArgumentException("Utilisez liste, zones, creer, suivi <id> ou uuid");
        };
        var request = HttpRequest.newBuilder(URI.create(url.replaceFirst("/$", "") + path))
                .timeout(Duration.ofSeconds(30)).header("X-Api-Key", key).header("Accept", "application/json");
        if (action.equals("creer")) {
            // Relire le même fichier en cas de reprise pour conserver le requestId.
            String body = Files.readString(Path.of("colis.json"));
            if (body.contains("UUID_") || body.contains("Awa Exemple") || body.contains("+221770000001"))
                throw new IllegalArgumentException("Remplacez les identifiants et le destinataire de démonstration.");
            request.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(body));
        }
        var client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        var result = client.send(request.build(), HttpResponse.BodyHandlers.ofString());
        if (result.statusCode() / 100 != 2)
            throw new IllegalStateException("HTTP " + result.statusCode() + " " + result.body());
        System.out.println(result.body());
    }
}
