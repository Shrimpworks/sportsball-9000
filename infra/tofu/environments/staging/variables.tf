variable "app_name" {
  description = "Existing production Worker name, without the staging suffix."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,40}$", var.app_name))
    error_message = "Use the same lowercase base name as the release workflow."
  }
}

variable "zone_name" {
  description = "Existing Cloudflare DNS zone."
  type        = string
}
