data "cloudflare_zone" "app" {
  filter = {
    name = var.zone_name
    account = {
      id = var.cloudflare_account_id
    }
  }
}

resource "cloudflare_workers_custom_domain" "app" {
  account_id = var.cloudflare_account_id
  hostname   = "${var.worker_name}.${var.zone_name}"
  service    = var.worker_name
  zone_id    = data.cloudflare_zone.app.id
}
