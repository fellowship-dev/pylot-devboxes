require "rails"
require "action_controller/railtie"
require "active_record"
require "sidekiq"

class Fixture < Rails::Application
  config.load_defaults 7.2
  config.root = __dir__
  config.eager_load = false
  config.secret_key_base = ENV.fetch("FIXTURE_SECRET")
  config.hosts = ["127.0.0.1"]
  config.logger = Logger.new($stdout)
  config.session_store :cookie_store, key: "_fixture_#{ENV.fetch('BASE_PORT')}"
end

ActiveRecord::Base.establish_connection(
  adapter: "postgresql", host: "127.0.0.1", port: ENV.fetch("PGPORT"),
  database: "fixture", username: ENV.fetch("PGUSER")
)

class Enterprise < ActiveRecord::Base
end

# An edit succeeds only after the local worker commits it.
class Rename
  include Sidekiq::Job
  sidekiq_options retry: false

  def perform(name)
    Enterprise.find(1).update!(name: name)
  end
end

class EnterprisesController < ActionController::Base
  def login
    render inline: <<~ERB
      <%= form_tag "/session" do %>
        <label>Email <input type="email" name="email" required></label>
        <label>Password <input type="password" name="password" required></label>
        <button>Sign in</button>
      <% end %>
    ERB
  end

  def sign_in
    return head :unauthorized unless params[:email] == "owner@example.invalid" &&
      params[:password] == "synthetic-only"

    reset_session
    session[:signed_in] = true
    redirect_to "/enterprise"
  end

  def show
    return redirect_to "/" unless session[:signed_in]

    @enterprise = Enterprise.find(1)
    render inline: <<~ERB
      <%= form_tag "/enterprise" do %>
        <label>Enterprise <%= text_field_tag :name, @enterprise.name, required: true %></label>
        <button>Save</button>
      <% end %>
    ERB
  end

  def update
    return head :unauthorized unless session[:signed_in]

    name = params.require(:name)
    Rename.perform_async(name)
    100.times do
      return redirect_to "/enterprise", status: :see_other if Enterprise.find(1).name == name
      sleep 0.05
    end
    head :gateway_timeout
  end
end

Fixture.initialize!
Fixture.routes.draw do
  root "enterprises#login"
  post "/session", to: "enterprises#sign_in"
  get "/enterprise", to: "enterprises#show"
  post "/enterprise", to: "enterprises#update"
end
