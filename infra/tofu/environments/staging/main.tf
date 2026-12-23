locals {
  app_name    = var.app_name
  worker_name = "${local.app_name}-staging"
}

module "custom_domain" {
  source = "../../modules/custom-domain"

  cloudflare_account_id = var.cloudflare_account_id
  worker_name           = local.worker_name
  zone_name             = var.zone_name
}
